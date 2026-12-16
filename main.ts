// Shelf-and-Pyramid: a selective shelf-momentum paper bot for pumpfun-replay.
//
// The harness sends one hello, then a batch per slot; each batch is answered with
// orders decided only from that batch and earlier ones (fully deterministic: no
// clock, no randomness, ties broken by mint address). Strategy in one breath:
// never snipe a launch. Wait until a coin has aged, built a real SOL shelf
// (reserve in a middle band), and is holding near its recent high on broad,
// distributed buying — then take a capped ticket, pyramid only into proven
// strength, and leave by mechanical rules (stop, trailing exit, profit bank,
// fade, time). Total exposure and per-coin exposure are hard-capped, so the
// downside of any single idea is a small fraction of the 10 SOL bankroll.
// Late in the window, if fewer than ~24 coins have round-tripped, the entry
// gates relax in steps (smaller tickets) so the 20-coin guardrail is met
// without forcing trades early.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const FEE_KEEP = 0.987; // curve fees on a sell, roughly (protocol + creator)

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape {
  createdSlot: number | null;
  firstPrice: number;
  peakPrice: number;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
}
interface Held {
  openedSlot: number;
  peakRatio: number;
  adds: number;
  lastAddSlot: number;
  banked: boolean;
  invested: number; // SOL committed by our buy orders for this position
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const boughtCoins = new Set<string>(); // distinct mints with a filled buy
let startTime = 0; // first event timestamp (seconds), for window progress
let nowTime = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function tapeOf(mint: string): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { createdSlot: null, firstPrice: 0, peakPrice: 0, trades: [], entries: 0, lastExitSlot: -1e9 };
    tapes.set(mint, t);
  }
  return t;
}

/** Flow over the last `window` slots: net SOL in, buy count, distinct buyers, biggest buyer share. */
function flow(t: Tape, slot: number, window: number) {
  let net = 0, buys = 0, sellSol = 0, buySol = 0;
  const buyers = new Map<string, number>();
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i];
    if (tr.slot < slot - window) break;
    if (tr.buy) {
      buys++; buySol += tr.sol; net += tr.sol;
      buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol; net -= tr.sol;
    }
  }
  let top = 0;
  for (const v of buyers.values()) if (v > top) top = v;
  return { net, buys, sellSol, buySol, buyers: buyers.size, topShare: buySol > 0 ? top / buySol : 1 };
}

/** Price change across a slot window, from the tape's recorded post-trade prices. */
function drift(t: Tape, slot: number, window: number): number {
  const last = t.trades[t.trades.length - 1];
  if (!last) return 0;
  let then = last.price;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    if (t.trades[i].slot < slot - window) break;
    then = t.trades[i].price;
  }
  return then > 0 ? last.price / then - 1 : 0;
}

function recentPeak(t: Tape, slot: number, window: number): number {
  let peak = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    if (t.trades[i].slot < slot - window) break;
    if (t.trades[i].price > peak) peak = t.trades[i].price;
  }
  return peak;
}

/** Estimated net SOL from selling `tokens` now, and its ratio to cost. */
function exitValue(state: BotState, mint: string): { ratio: number; tokens: bigint } | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.token_amount === 0n) return null;
  const t = Number(pos.token_amount);
  const gross = (Number(curve.virtual_quote_reserves) * t) / (Number(curve.virtual_token_reserves) + t);
  const net = gross * FEE_KEEP - Number(state.txFeeLamports());
  const cost = Number(pos.cost_lamports);
  return { ratio: cost > 0 ? net / cost : 0, tokens: pos.token_amount };
}

function pendingFor(state: BotState, mint: string, side: 'buy' | 'sell'): number {
  let n = 0;
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) n++;
  return n;
}

/** SOL already committed: position costs plus buys still in flight. */
function exposure(state: BotState): number {
  let sum = 0;
  for (const pos of state.positions.values()) sum += Number(pos.cost_lamports) / SOL;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') sum += Number(p.order.quote_lamports) / SOL;
  }
  return sum;
}

/** 0 = selective; higher relaxes entry gates late so the 20-coin guardrail is met. */
function relaxLevel(): number {
  const elapsedH = startTime > 0 ? (nowTime - startTime) / 3600 : 0;
  const n = boughtCoins.size;
  if (elapsedH > 4.6 && n < 24) return 3;
  if (elapsedH > 3.4 && n < 22) return 2;
  if (elapsedH > 2.0 && n < 15) return 1;
  return 0;
}

interface Candidate { mint: string; score: number; ticket: number }

function evaluate(state: BotState, mint: string, slot: number, relax: number): Candidate | null {
  const curve = state.curves.get(mint);
  const t = tapes.get(mint);
  if (!curve || !t || curve.complete || t.createdSlot === null) return null;
  if (held.has(mint) || pendingFor(state, mint, 'buy') > 0) return null;
  if (t.entries >= 2 || slot - t.lastExitSlot < 700) return null;

  const age = slot - t.createdSlot;
  const rq = Number(curve.real_quote_reserves) / SOL; // real SOL shelf
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || t.firstPrice <= 0) return null;
  const multiple = price / t.firstPrice;
  const offPeak = t.peakPrice > 0 ? price / t.peakPrice : 1;
  const near = recentPeak(t, slot, 600);
  const shelfHold = near > 0 ? price / near : 1; // holding near the recent high = a shelf, not a slide
  const f = flow(t, slot, 160);
  const fLong = flow(t, slot, 600);
  const d = drift(t, slot, 160);

  // Gates by relaxation level: [minAge, rqLo, rqHi, minNet, minBuyers, maxTopShare, minShelf, maxDrift]
  const gates = [
    [450, 6, 55, 1.6, 10, 0.34, 0.93, 0.3],
    [380, 5, 65, 1.0, 7, 0.42, 0.9, 0.42],
    [260, 3.5, 80, 0.45, 5, 0.55, 0.85, 0.6],
    [140, 2.5, 92, 0.15, 3, 0.75, 0.78, 0.9],
  ][relax];
  const [minAge, rqLo, rqHi, minNet, minBuyers, maxTop, minShelf, maxDrift] = gates;

  if (age < minAge || age > 16000) return null; // anti-snipe: let the launch dust settle
  if (rq < rqLo || rq > rqHi) return null; // a real shelf, not dust and not about to graduate
  if (multiple < 1.5 || multiple > 8) return null; // proven demand, not already vertical
  if (offPeak < 0.78) return null; // not a coin that already round-tripped down
  if (shelfHold < minShelf) return null;
  if (f.net < minNet || f.buyers < minBuyers || f.topShare > maxTop) return null;
  if (f.sellSol > f.buySol * 0.6) return null; // distribution into strength: skip
  if (d < 0.0 || d > maxDrift) return null; // momentum, but not a single vertical candle
  if (relax === 0 && fLong.net < 1.2) return null;

  const cap = Number(state.maxBuyLamports(mint)) / SOL;
  if (cap < 0.013) return null;
  const base = relax >= 2 ? 0.05 : relax === 1 ? 0.07 : 0.11;
  const strength = Math.min(1.8, 0.7 + f.net / 4 + f.buyers / 40);
  const ticket = Math.min(cap * 0.98, base * strength, 0.2);
  if (ticket < 0.013) return null;
  const score = f.net * 2 + f.buyers * 0.12 + shelfHold * 2 + Math.min(rq, 50) / 25 - Math.abs(d) * 2;
  return { mint, score, ticket };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy') boughtCoins.add(fill.mint);
    }
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > 0) {
        if (startTime === 0) startTime = ts;
        if (ts > nowTime) nowTime = ts;
      }
      const t = tapeOf(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        t.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.peakPrice = t.firstPrice;
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_quote_reserves) === 0n
          ? 1n : BigInt(e.virtual_token_reserves));
        if (t.firstPrice === 0) t.firstPrice = price;
        if (price > t.peakPrice) t.peakPrice = price;
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.quote_amount) / SOL, user: e.user, price });
        if (t.trades.length > 500) t.trades.splice(0, t.trades.length - 500);
        touched.add(e.mint);
      } else if (e.event === 'CompleteEvent') {
        held.delete(e.mint);
      }
    }

    // Drop metadata for positions the account no longer holds (closed/flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && pendingFor(state, mint, 'buy') === 0) {
        held.delete(mint);
        const t = tapes.get(mint);
        if (t) t.lastExitSlot = slot;
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let free = Number(state.freeCashLamports()) / SOL;

    // ---- mechanical exits first: they free slots and cap the downside ----
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= maxOrders) break;
      const meta = held.get(mint);
      const ev = exitValue(state, mint);
      if (!meta || !ev) continue;
      if (ev.ratio > meta.peakRatio) meta.peakRatio = ev.ratio;
      if (pendingFor(state, mint, 'sell') > 0) continue;
      const curve = state.curves.get(mint);
      if (curve?.complete) continue;
      const t = tapes.get(mint);
      const fade = t ? flow(t, slot, 90) : null;
      const heldSlots = slot - meta.openedSlot;
      const trailGap = meta.peakRatio >= 2.5 ? 0.22 : 0.18;

      let sellAll = false;
      let slip = 2500;
      if (ev.ratio <= 0.87) { sellAll = true; slip = 4000; } // hard stop
      else if (meta.peakRatio >= 1.25 && ev.ratio <= meta.peakRatio * (1 - trailGap)) sellAll = true;
      else if (ev.ratio >= 1.42) sellAll = true; // bank the move, do not round-trip it
      else if (fade && fade.net < -0.9 && ev.ratio < 1.1) sellAll = true; // crowd leaving
      else if (heldSlots > 1400 && ev.ratio < 1.05) sellAll = true; // dead money
      else if (heldSlots > 12000) sellAll = true; // time stop

      if (sellAll) {
        if (pendingFor(state, mint, 'buy') > 0 && ev.ratio > 0.72) continue;
        orders.push({ side: 'sell', mint, token_amount: ev.tokens, max_slippage_bps: slip });
        meta.banked = true;
        continue;
      }
      // Bank 25% once at +30%; the rest rides to the +42% bank / trailing rule.
      if (!meta.banked && ev.ratio >= 1.3) {
        const part = (ev.tokens * 25n) / 100n;
        if (part > 0n) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 2000 });
          meta.banked = true;
        }
      }
    }

    // ---- pyramid only into proven strength, inside the exposure caps ----
    let committed = exposure(state);
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= maxOrders) break;
      const meta = held.get(mint);
      const ev = exitValue(state, mint);
      const t = tapes.get(mint);
      if (!meta || !ev || !t || meta.adds >= 3) continue;
      if (pendingFor(state, mint, 'buy') > 0 || pendingFor(state, mint, 'sell') > 0) continue;
      if (slot - meta.lastAddSlot < 150 || slot - meta.openedSlot < 150) continue;
      const need = [1.35, 1.9, 2.8][meta.adds];
      if (ev.ratio < need) continue;
      const f = flow(t, slot, 160);
      const near = recentPeak(t, slot, 600);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (f.net < 0.7 || f.buyers < 6 || (near > 0 && price / near < 0.93)) continue;
      if (meta.invested >= 1.3 || committed >= 3.5) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(cap * 0.98, [0.24, 0.4, 0.6][meta.adds], 1.4 - meta.invested, 3.5 - committed, free - txSol);
      if (amount < 0.013) continue;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: 1200,
      });
      meta.adds++;
      meta.lastAddSlot = slot;
      meta.invested += amount;
      committed += amount;
      free -= amount + txSol;
    }

    // ---- fresh entries, best shelf first, slots and exposure permitting ----
    const relax = relaxLevel();
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && committed < 3.5) {
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        const c = evaluate(state, mint, slot, relax);
        if (c) candidates.push(c);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let opened = 0;
      for (const c of candidates) {
        if (opened >= slotsFree || orders.length >= maxOrders) break;
        const amount = Math.min(c.ticket, 3.5 - committed, free - txSol);
        if (amount < 0.013) continue;
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: 1200,
        });
        const t = tapeOf(c.mint);
        t.entries++;
        held.set(c.mint, {
          openedSlot: slot, peakRatio: 1, adds: 0, lastAddSlot: slot,
          banked: false, invested: amount,
        });
        committed += amount;
        free -= amount + txSol;
        opened++;
      }
    }

    return orders;
  },
});
