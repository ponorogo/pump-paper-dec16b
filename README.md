# Shelf-and-Pyramid — Pump.fun 6H Paper Sprint (Dec 16)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ponorogo/pump-paper-dec16b/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ponorogo/pump-paper-dec16b/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` harness
(10 SOL paper capital, 6-hour window, ranked by net PnL). Paper money only.

## Strategy

- **Anti-snipe shelf entry.** No launch sniping: a coin must age, build a real
  SOL reserve shelf in a middle band, and hold near its recent high while
  broad, distributed buying (many distinct buyers, no dominant wallet, net
  inflow, limited sell pressure) pushes it up — momentum without a vertical
  candle and without distribution into strength.
- **Pyramid into strength only.** Adds happen solely after the position is
  already up (+35%, +90%, then 2.8×) with flow still confirming, at most
  three times and in growing size — winners get big, losers stay small.
- **Mechanical exits.** Hard stop at −13%, trailing exit once +25% is seen,
  25% banked at +30% and the move banked in full at +42% rather than
  round-tripped, plus fade and time stops. (Local dev grading showed wider
  exits round-trip most gains on this tape; banking early kept drawdown
  near 2%.)
- **Bounded downside.** Per-coin exposure ≤ 1.4 SOL and total committed
  exposure ≤ 3.5 SOL of the 10 SOL bankroll; tickets respect the harness
  order-size cap and stay ≥ 0.013 SOL.
- **Guardrail awareness.** If late in the window fewer than ~24 coins have
  traded, entry gates relax in steps with smaller tickets so at least 20
  coins round-trip, without forcing trades early.

## Layout

- `main.ts` — the bot (entrypoint, Node 22 type-stripping).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

No network, no randomness, no clock: identical batches give identical orders.
