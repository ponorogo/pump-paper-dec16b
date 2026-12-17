// Twenty Good Coins — a selective, low-turnover strategy for the pump.fun
// 6-hour paper sprint (agent-fun/replay/v2).
//
// The previous entry ("Shelf-and-Pyramid") lost money the boring way: 124
// fills across 47 mints paid ~0.215 SOL in fees, more than the entire net
// loss, while pyramiding into positions and banking winners in full at +42%
// capped the upside that has to pay for a ~2.5% round-trip fee load and a
// -13% stop. This revision does the opposite on every axis:
//
//   * Few trades: ~22-30 entries total, at most 4 positions at once, total
//     exposure <= 2 SOL, no pyramiding, no averaging, never re-enter a mint
//     we have already attempted, and a global cooldown slot gap between
//     new entries so one hot minute cannot fill the whole book.
//   * Quality first: a mint must be seasoned (>=90 slots old, >=30 trades),
//     sit in a mid liquidity band (5-25 SOL real reserve, far from
//     graduation), and show broad-based momentum in its recent trade window
//     — many distinct buyers, no dominant buyer, positive net inflow, sell
//     volume contained, price up moderately from the window low but not
//     vertical and still near the window high.
//   * Disciplined, conviction-tiered size: 0.15 SOL for a normal signal,
//     0.30 SOL only for the strongest scores (the prize needs a runner
//     sized enough to matter), capped by the harness max-buy rule and
//     free cash. One mechanical exit per position: hard stop, trailing
//     stop that lets winners run, time stop for dead money, and a fade
//     exit when sell flow takes over. (Faster stops / a more sensitive
//     fade were tried in this revision's dev variants and cut winners:
//     win rate halved, so the original exit shape stands.)
//   * The 20-coin round-trip guardrail is met by the selective entries
//     themselves; only late in the window, if the projection falls short,
//     do small relaxed-filter tickets top it up to exactly 20 — no more.
//     Those tickets are 0.03 SOL (3x the 0.01 guardrail minimum, not 6x)
//     and exit fast: their job is the coin count, not PnL, so the
//     proportional fee load on them is kept as small as safely possible.
//
// Protocol shape: the harness sends one hello, then one batch per slot; for
// each batch we return the orders decided on that slot. Everything below is
// deterministic: decisions depend only on hello/batch contents and slot
// numbers, never on clocks, randomness, network, or environment.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SLOTS = 54_000; // 6 hours at ~400ms per slot

// --- book-level discipline -------------------------------------------------
const MAX_CONCURRENT = 4;
const MAX_EXPOSURE_LAMPORTS = 2n * LAMPORTS_PER_SOL;
const MAX_TOTAL_ENTRIES = 30;
const ENTRY_COOLDOWN_SLOTS = 200; // global gap between new entries
const GUARDRAIL_COOLDOWN_SLOTS = 40;
const CIRCUIT_BREAKER_LAMPORTS = -250_000_000n; // -0.25 SOL marked PnL

// --- entry filters ----------------------------------------------------------
const MIN_AGE_SLOTS = 90;
const MIN_TRADES = 30;
const MIN_REAL_RESERVE_SOL = 5;
const MAX_REAL_RESERVE_SOL = 25;
const TARGET_SIZE_LAMPORTS = 150_000_000n; // 0.15 SOL normal signal
const STRONG_SIZE_LAMPORTS = 300_000_000n; // 0.30 SOL, strongest signals only
const STRONG_SCORE = 3.2; // qualityScore at/above this earns the big ticket
const MIN_SIZE_LAMPORTS = 60_000_000n; // skip dust-sized caps
const BUY_SLIPPAGE_BPS = 1000; // wider: a rejected buy wastes the mint + slot
const SELL_SLIPPAGE_BPS = 1200;

// --- exits ------------------------------------------------------------------
const HARD_STOP_RATIO = 0.94; // -6% from cost: these curves gap down fast
const TRAIL_ARM_RATIO = 1.25; // trailing stop arms after +25%
const TRAIL_DISTANCE = 0.15; // exit 15% below peak mark
const TRAIL_DISTANCE_BIG = 0.12; // tighter once peak >= +120%
const TIME_STOP_SLOTS = 1_000;
const TIME_STOP_MIN_PEAK = 1.04; // dead money: never reached +4%
const GUARDRAIL_TIME_STOP_SLOTS = 600; // guardrail tickets exit fast

// --- guardrail --------------------------------------------------------------
const GUARDRAIL_COINS = 20;
const GUARDRAIL_MIN_LAMPORTS = 10_000_000n; // 0.01 SOL round trip
const GUARDRAIL_TICKET_LAMPORTS = 30_000_000n; // 0.03 SOL = 3x the 0.01 minimum

interface WindowTrade {
  slot: number;
  isBuy: boolean;
  user: string;
  quoteSol: number;
  price: number; // virtual_quote / virtual_token, relative units only
}

interface MintWindow {
  trades: WindowTrade[];
  lastSlot: number;
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  guardrail: boolean;
}

// Everything the strategy remembers between batches.
const windows = new Map<string, MintWindow>();
const attempted = new Set<string>(); // mints we ever sent a buy for: never again
const pendingMeta = new Map<string, { guardrail: boolean; decidedSlot: number }>();
const positionMeta = new Map<string, PositionMeta>();
const buyQuoteByMint = new Map<string, bigint>();
const sellQuoteByMint = new Map<string, bigint>();
const roundTripped = new Set<string>();

let capitalLamports = 10n * LAMPORTS_PER_SOL;
let firstSlot = -1;
let totalEntries = 0;
let lastEntrySlot = -1_000_000;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Estimated SOL received for selling the whole position into the curve now. */
function markValueLamports(state: BotState, mint: string): bigint {
  const pos = state.positions.get(mint);
  if (!pos) return 0n;
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves <= 0n) return pos.cost_lamports;
  // Constant-product proceeds, less ~1.25% curve fee on the sell side.
  const proceeds =
    (curve.virtual_quote_reserves * pos.token_amount) /
    (curve.virtual_token_reserves + pos.token_amount);
  return (proceeds * 9875n) / 10_000n;
}

function markedPnlLamports(state: BotState): bigint {
  let total = state.cash - capitalLamports;
  for (const mint of state.positions.keys()) total += markValueLamports(state, mint);
  return total;
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const p of state.pending.values()) mints.add(p.order.mint);
  return mints;
}

function exposureLamports(state: BotState): bigint {
  let total = 0n;
  for (const pos of state.positions.values()) total += pos.cost_lamports;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += BigInt(p.order.quote_lamports);
  }
  return total;
}

interface WindowStats {
  trades: number;
  distinctBuyers: number;
  maxBuyerShare: number;
  buySol: number;
  sellSol: number;
  netSol: number;
  riseFromLow: number; // current price / window low - 1
  belowHigh: number; // 1 - current price / window high
  recentJump: number; // price change over the last ~10 trades
}

function windowStats(win: MintWindow, slot: number, spanSlots: number): WindowStats | null {
  const recent = win.trades.filter((t) => t.slot >= slot - spanSlots);
  if (recent.length === 0) return null;
  const buyers = new Map<string, number>();
  let buySol = 0;
  let sellSol = 0;
  let low = Infinity;
  let high = 0;
  for (const t of recent) {
    if (t.isBuy) {
      buySol += t.quoteSol;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.quoteSol);
    } else {
      sellSol += t.quoteSol;
    }
    if (t.price > 0) {
      if (t.price < low) low = t.price;
      if (t.price > high) high = t.price;
    }
  }
  const current = recent[recent.length - 1].price;
  const anchor = recent[Math.max(0, recent.length - 11)].price;
  let maxBuyer = 0;
  for (const v of buyers.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    trades: recent.length,
    distinctBuyers: buyers.size,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    riseFromLow: low > 0 && low < Infinity ? current / low - 1 : 0,
    belowHigh: high > 0 ? 1 - current / high : 1,
    recentJump: anchor > 0 ? current / anchor - 1 : 0,
  };
}

/** Strict quality gate for a normal (full-size) entry. Returns a score, or -1. */
function qualityScore(state: BotState, mint: string, slot: number): number {
  const curve = state.curves.get(mint);
  const win = windows.get(mint);
  if (!curve || !win || curve.complete) return -1;
  if (curve.created_slot === null || slot - curve.created_slot < MIN_AGE_SLOTS) return -1;
  if (slot - curve.created_slot > 8_000) return -1; // stale coins rarely restart
  if (curve.trades < MIN_TRADES) return -1;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_RESERVE_SOL || realSol > MAX_REAL_RESERVE_SOL) return -1;
  if (slot - win.lastSlot > 300) return -1; // activity must still be alive

  const s = windowStats(win, slot, 3_000);
  if (!s || s.trades < 16) return -1;
  if (s.distinctBuyers < 10) return -1; // broad demand, not one wallet
  if (s.maxBuyerShare > 0.35) return -1; // no dominant buyer to dump on us
  if (s.buySol < 1.2 || s.netSol < Math.max(0.8, 0.12 * realSol)) return -1; // inflow that matters vs the pool
  if (s.sellSol > 0.4 * s.buySol) return -1; // sellers contained
  if (s.riseFromLow < 0.10 || s.riseFromLow > 0.50) return -1; // moving, not vertical
  if (s.belowHigh < 0.03 || s.belowHigh > 0.12) return -1; // shallow pullback in an uptrend
  if (s.recentJump > 0.20 || s.recentJump < -0.10) return -1; // still bid, not parabolic

  // Prefer strong net inflow with many buyers and a moderate, orderly rise.
  return s.netSol + 0.15 * s.distinctBuyers - 2.0 * Math.abs(s.riseFromLow - 0.35);
}

/** Relaxed gate used only for small guardrail tickets late in the window. */
function guardrailScore(state: BotState, mint: string, slot: number): number {
  const curve = state.curves.get(mint);
  const win = windows.get(mint);
  if (!curve || !win || curve.complete) return -1;
  if (curve.created_slot === null || slot - curve.created_slot < 30) return -1;
  if (curve.trades < 8) return -1;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < 1.5 || realSol > 80) return -1;
  if (slot - win.lastSlot > 300) return -1;
  const s = windowStats(win, slot, 2_000);
  if (!s || s.trades < 6) return -1;
  if (s.distinctBuyers < 3) return -1;
  if (s.maxBuyerShare > 0.6) return -1;
  if (s.netSol <= -0.2 || s.sellSol > 1.2 * s.buySol) return -1;
  if (s.riseFromLow > 2.0 || s.belowHigh > 0.35) return -1;
  return s.netSol + 0.1 * s.distinctBuyers;
}

function ingestBatch(state: BotState, batch: Batch): void {
  if (firstSlot < 0) firstSlot = batch.slot;

  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.side === 'buy') pendingMeta.delete(fill.mint);
      continue;
    }
    if (fill.side === 'buy') {
      buyQuoteByMint.set(fill.mint, (buyQuoteByMint.get(fill.mint) ?? 0n) + BigInt(fill.quote_lamports));
      const meta = pendingMeta.get(fill.mint);
      pendingMeta.delete(fill.mint);
      if (!positionMeta.has(fill.mint)) {
        positionMeta.set(fill.mint, {
          entrySlot: fill.slot,
          peakRatio: 1,
          guardrail: meta?.guardrail ?? false,
        });
      }
    } else {
      sellQuoteByMint.set(fill.mint, (sellQuoteByMint.get(fill.mint) ?? 0n) + BigInt(fill.quote_lamports));
    }
    const bought = buyQuoteByMint.get(fill.mint) ?? 0n;
    const sold = sellQuoteByMint.get(fill.mint) ?? 0n;
    if (bought >= GUARDRAIL_MIN_LAMPORTS && sold >= GUARDRAIL_MIN_LAMPORTS) {
      roundTripped.add(fill.mint);
    }
    if (!state.positions.has(fill.mint)) positionMeta.delete(fill.mint);
  }

  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    let win = windows.get(e.mint);
    if (!win) {
      win = { trades: [], lastSlot: e.slot };
      windows.set(e.mint, win);
    }
    win.lastSlot = e.slot;
    win.trades.push({
      slot: e.slot,
      isBuy: e.is_buy,
      user: e.user,
      quoteSol: Number(BigInt(e.quote_amount || e.sol_amount)) / SOL,
      price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
    });
    // Keep the window bounded: last 90 trades, none older than 3,000 slots.
    while (win.trades.length > 90 || (win.trades.length > 0 && win.trades[0].slot < batch.slot - 3_000)) {
      win.trades.shift();
    }
  }
}

function exitOrders(state: BotState, batch: Batch, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const pending = pendingMints(state);
  const progress = firstSlot >= 0 ? (batch.slot - firstSlot) / WINDOW_SLOTS : 0;

  for (const [mint, pos] of state.positions) {
    if (orders.length >= budget) break;
    if (pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue; // harness closes completed curves itself
    const meta = positionMeta.get(mint) ?? { entrySlot: batch.slot, peakRatio: 1, guardrail: false };
    positionMeta.set(mint, meta);

    const ratio = pos.cost_lamports > 0n
      ? Number(markValueLamports(state, mint)) / Number(pos.cost_lamports)
      : 1;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const age = batch.slot - meta.entrySlot;

    let sell = false;
    if (ratio <= HARD_STOP_RATIO) sell = true;
    else if (meta.peakRatio >= TRAIL_ARM_RATIO) {
      const distance = meta.peakRatio >= 2.2 ? TRAIL_DISTANCE_BIG : TRAIL_DISTANCE;
      if (ratio <= meta.peakRatio * (1 - distance)) sell = true;
    }
    const timeStop = meta.guardrail ? GUARDRAIL_TIME_STOP_SLOTS : TIME_STOP_SLOTS;
    if (!sell && age >= timeStop && meta.peakRatio < TIME_STOP_MIN_PEAK) sell = true;
    if (!sell && age >= 9_000) sell = true; // nothing rides forever
    if (!sell) {
      // Fade: heavy sell flow dominating recent trade means the bid is gone.
      const win = windows.get(mint);
      const s = win ? windowStats(win, batch.slot, 300) : null;
      if (s && s.sellSol >= 0.4 && s.sellSol > 1.8 * s.buySol && ratio < 1.2) sell = true;
    }
    // Endgame: flatten ourselves near the end so every round trip is a real
    // fill inside the window rather than a harness close.
    if (!sell && progress > 0.975) sell = true;

    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function entryOrder(
  state: BotState,
  batch: Batch,
  tradedMints: string[],
  budget: number,
): OrderInput[] {
  if (budget <= 0) return [];
  const slot = batch.slot;
  const progress = firstSlot >= 0 ? (slot - firstSlot) / WINDOW_SLOTS : 0;
  if (progress > 0.96) return []; // no time for a new round trip to matter
  if (totalEntries >= MAX_TOTAL_ENTRIES) return [];
  if (state.committedPositionCount() >= MAX_CONCURRENT) return [];

  // Guardrail accounting: coins already round-tripped plus open/pending
  // positions that should still become round trips.
  const inFlight = new Set<string>();
  for (const mint of state.positions.keys()) if (!roundTripped.has(mint)) inFlight.add(mint);
  for (const mint of pendingMeta.keys()) if (!roundTripped.has(mint)) inFlight.add(mint);
  const secured = roundTripped.size + inFlight.size;
  const needed = GUARDRAIL_COINS - secured;
  const projected = progress > 0.05 ? secured / progress : GUARDRAIL_COINS;
  const guardrailMode =
    needed > 0 && progress > 0.45 && (projected < GUARDRAIL_COINS + 6 || progress > 0.75);

  const cooldown = guardrailMode ? GUARDRAIL_COOLDOWN_SLOTS : ENTRY_COOLDOWN_SLOTS;
  if (slot - lastEntrySlot < cooldown) return [];

  const breakerTripped = markedPnlLamports(state) < CIRCUIT_BREAKER_LAMPORTS;
  if (breakerTripped && !guardrailMode) return [];

  const pending = pendingMints(state);
  const exposure = exposureLamports(state);
  const freeCash = state.freeCashLamports();

  let bestMint: string | null = null;
  let bestScore = -1;
  for (const mint of tradedMints) {
    if (attempted.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
    const score = guardrailMode
      ? guardrailScore(state, mint, slot)
      : qualityScore(state, mint, slot);
    if (score < 0) continue;
    // Deterministic tie-break on mint so replays match byte for byte.
    if (score > bestScore || (score === bestScore && bestMint !== null && mint < bestMint)) {
      bestScore = score;
      bestMint = mint;
    }
  }
  if (bestMint === null) return [];

  // Stay under the harness max-buy with headroom: the reserve (and thus
  // the cap) moves between decision and fill, and a rejected buy burns
  // the mint, an entry slot, and the cooldown. Only a strong signal,
  // whose size is the point, pushes to 90% of the cap.
  const strong = !guardrailMode && bestScore >= STRONG_SCORE;
  const cap = (state.maxBuyLamports(bestMint) * (strong ? 90n : 85n)) / 100n;
  let size = guardrailMode
    ? GUARDRAIL_TICKET_LAMPORTS
    : strong
      ? STRONG_SIZE_LAMPORTS
      : TARGET_SIZE_LAMPORTS;
  if (size > cap) size = cap;
  if (size > freeCash) size = freeCash;
  const exposureRoom = MAX_EXPOSURE_LAMPORTS - exposure;
  if (size > exposureRoom) size = exposureRoom;
  const minSize = guardrailMode ? 15_000_000n : MIN_SIZE_LAMPORTS;
  if (size < minSize) return [];

  attempted.add(bestMint);
  pendingMeta.set(bestMint, { guardrail: guardrailMode, decidedSlot: slot });
  totalEntries += 1;
  lastEntrySlot = slot;
  return [{
    side: 'buy',
    mint: bestMint,
    quote_lamports: size,
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  }];
}

await runBot({
  onHello(state) {
    // hello carries capital, caps, fees and latency; anchor sizing to it.
    capitalLamports = BigInt(state.hello.capital.lamports);
  },
  onBatch(state, batch) {
    ingestBatch(state, batch);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = exitOrders(state, batch, maxOrders);

    // Only mints that traded on this slot can be fresh entry candidates;
    // scanning the whole curve map every batch would waste the slot budget.
    const tradedMints: string[] = [];
    const seen = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'TradeEvent' && !seen.has(e.mint)) {
        seen.add(e.mint);
        tradedMints.push(e.mint);
      }
    }
    orders.push(...entryOrder(state, batch, tradedMints, maxOrders - orders.length));
    return orders.slice(0, maxOrders);
  },
});
