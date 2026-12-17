// Broad-Inflow Early Entry, Pyramided Green — pump.fun 6h paper sprint.
// Selective-flow, loss-minimizing: only coins with broad distinct-buyer inflow,
// positive net flow and a real reserve deep enough for the size cap get a small
// 0.03 SOL probe. Mechanical exits (take-profit, stop-loss, trailing stop,
// time stop, sell-pressure flip) close every probe; one entry per mint ever.
// Guardrail plan: 20+ distinct mints round-tripped at >=0.01 SOL, tiny stakes
// keep drawdown far below the 50% cap. Fully deterministic: no randomness.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const STAKE = 20_000_000n; // 0.02 SOL probe, small on purpose
const MIN_BUY = 11_000_000n; // safely above the 0.01 SOL round-trip floor
const MAX_POSITIONS = 5;
const TAKE_PROFIT = 1.45;
const STOP_LOSS = 0.8;
const TRAIL_ARM = 1.25;
const TRAIL_GIVEBACK = 0.85;
const TIME_STOP_SLOTS = 900; // ~6 minutes
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 4000;

interface Flow {
  buyers: Set<string>;
  buyCount: number;
  sellCount: number;
  buySol: number;
  sellSol: number;
  biggestBuyerSol: number;
  perBuyer: Map<string, number>;
  firstSlot: number;
  lastSellSlot: number;
  recentSellSol: number;
  recentSlot: number;
}

interface Open {
  entrySlot: number;
  peakRatio: number;
  stake: bigint;
}

const flows = new Map<string, Flow>();
const entered = new Set<string>();
const open = new Map<string, Open>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let firstSlot = -1;
let roundTrips = 0;

function flowFor(mint: string, slot: number): Flow {
  let f = flows.get(mint);
  if (!f) {
    f = {
      buyers: new Set(), buyCount: 0, sellCount: 0, buySol: 0, sellSol: 0,
      biggestBuyerSol: 0, perBuyer: new Map(), firstSlot: slot,
      lastSellSlot: -1, recentSellSol: 0, recentSlot: slot,
    };
    flows.set(mint, f);
  }
  return f;
}

function recordFlow(mint: string, slot: number, isBuy: boolean, sol: number, user: string): void {
  const f = flowFor(mint, slot);
  if (slot - f.recentSlot > 150) { f.recentSellSol = 0; f.recentSlot = slot; }
  if (isBuy) {
    f.buyCount += 1;
    f.buySol += sol;
    f.buyers.add(user);
    const mine = (f.perBuyer.get(user) ?? 0) + sol;
    f.perBuyer.set(user, mine);
    if (mine > f.biggestBuyerSol) f.biggestBuyerSol = mine;
  } else {
    f.sellCount += 1;
    f.sellSol += sol;
    f.lastSellSlot = slot;
    f.recentSellSol += sol;
  }
}

// A coin qualifies when inflow is broad (many distinct buyers, no single
// wallet dominating), net flow is clearly positive, sells are a minority,
// and the real reserve can absorb our probe under the 1%-of-reserve cap.
// Thresholds relax late in the window only if the 20-mint guardrail is at risk.
function qualifies(mint: string, slot: number, cap: bigint, reserveSol: number): boolean {
  const f = flows.get(mint);
  if (!f || entered.has(mint)) return false;
  if (entered.size >= 30) return false; // hard cap of 30: fees punish overtrading
  if (cap < MIN_BUY || reserveSol > 35) return false;
  const elapsed = firstSlot < 0 ? 0 : slot - firstSlot;
  const needMints = roundTrips + open.size + pendingBuy.size < 24;
  const late = needMints && elapsed > 20_000;
  const veryLate = needMints && elapsed > 40_000;
  if (reserveSol < (veryLate ? 1.1 : late ? 2 : 3)) return false;
  const minBuyers = veryLate ? 3 : late ? 6 : 10;
  const minNet = veryLate ? 0.3 : late ? 1.5 : 4;
  if (f.buyers.size < minBuyers) return false;
  if (f.buySol - f.sellSol < minNet) return false;
  if (f.sellCount > 0 && f.buyCount < f.sellCount * 2) return false;
  if (f.buySol > 0 && f.biggestBuyerSol / f.buySol > 0.6) return false; // one-wallet pump
  if (f.recentSellSol > 0.35 * Math.max(f.buySol, 0.001)) return false; // dumping now
  if (slot - f.firstSlot > 6_000 && !late) return false; // stale coin, move on
  return true;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        pendingBuy.delete(fill.mint);
        if (fill.status === 'filled') {
          open.set(fill.mint, { entrySlot: batch.slot, peakRatio: 1, stake: BigInt(fill.quote_lamports) });
        } else {
          entered.delete(fill.mint); // rejected/failed buy: mint may be retried later
        }
      } else {
        pendingSell.delete(fill.mint);
        if (fill.status === 'filled' && open.delete(fill.mint)) roundTrips += 1;
      }
    }
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        recordFlow(e.mint, e.slot, e.is_buy, Number(BigInt(e.quote_amount)) / SOL, e.user);
      } else if (e.event === 'CreateEvent') {
        flowFor(e.mint, e.slot);
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Exits first: free slots before considering new probes.
    for (const [mint, pos] of state.positions) {
      const held = open.get(mint) ?? { entrySlot: batch.slot, peakRatio: 1, stake: pos.cost_lamports };
      open.set(mint, held);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const value = curve.virtual_token_reserves > 0n
        ? (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves
        : 0n;
      const ratio = pos.cost_lamports > 0n ? Number(value) / Number(pos.cost_lamports) : 1;
      if (ratio > held.peakRatio) held.peakRatio = ratio;
      const f = flows.get(mint);
      const flipped = f !== undefined && f.recentSellSol > 0.5 && ratio < 1.05;
      const exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (held.peakRatio >= TRAIL_ARM && ratio <= held.peakRatio * TRAIL_GIVEBACK) ||
        batch.slot - held.entrySlot >= TIME_STOP_SLOTS ||
        flipped;
      if (exit && orders.length < maxOrders) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        pendingSell.add(mint);
      }
    }

    // Entries: rank qualifying coins by distinct buyers, then net inflow.
    let slots = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    if (slots > 0 && orders.length < maxOrders) {
      const candidates: { mint: string; score: number; amount: bigint }[] = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || !e.is_buy) continue;
        const curve = state.curves.get(e.mint);
        if (!curve || curve.complete) continue;
        const cap = state.maxBuyLamports(e.mint);
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (!qualifies(e.mint, batch.slot, cap, reserveSol)) continue;
        const f = flows.get(e.mint)!;
        const amount = cap < STAKE ? cap : STAKE;
        candidates.push({ mint: e.mint, score: f.buyers.size * 10 + (f.buySol - f.sellSol), amount });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      const seen = new Set<string>();
      for (const c of candidates) {
        if (slots <= 0 || orders.length >= maxOrders) break;
        if (seen.has(c.mint) || entered.has(c.mint)) continue;
        seen.add(c.mint);
        if (free < c.amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        entered.add(c.mint);
        pendingBuy.add(c.mint);
        free -= c.amount + tx;
        slots -= 1;
      }
    }
    return orders;
  },
});
