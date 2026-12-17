# Twenty Good Coins

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ponorogo/pump-paper-dec16b/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ponorogo/pump-paper-dec16b/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A selective, low-turnover strategy for the pump.fun 6-hour paper sprint
(`pumpfun-replay/v2`): 10 SOL of paper capital over a 6-hour window of
bonding-curve data, ranked by net PnL, with guardrails requiring round trips
of at least 0.01 SOL in at least 20 distinct coins, max 50% drawdown, and at
most 5 open positions. Paper only — no real funds are ever at risk.

## Why this revision exists

The previous entry, "Shelf-and-Pyramid", finished its dev run at
**-0.102 SOL** (interim top ~62.9%). The post-mortem was unambiguous:

- **Overtrading ate the edge.** 56 round trips across 47 mints and 124 fills
  paid ~0.215 SOL in fees — more than the entire net loss. With ~1.25% curve
  fees per side plus transaction fees and a 2% failed-transaction rate, every
  round trip starts ~2.5% underwater; volume is a cost, not a strategy.
- **Pyramiding concentrated risk** by adding to positions instead of letting
  the original thesis stand or fall on its own.
- **Banking winners in full at +42% capped the upside** while a -13% stop
  and the fee load kept the downside — a 28.6% win rate cannot survive that
  payoff asymmetry.
- **Guardrail relaxation overshot wildly**, trading far more than the
  20 distinct coins actually required.

"Twenty Good Coins" is the deliberate opposite: trade rarely, only when the
tape is genuinely broad and strong, size once, and let winners run.

## Strategy

**Book discipline.** Roughly 22–30 entries total, at most 4 positions open at
once, total exposure capped at 2 SOL, no pyramiding or averaging, never
re-enter a mint that was already attempted, and a global cooldown between
new entries so one hot minute cannot fill the book. A circuit breaker halts
new entries if marked PnL falls below -0.25 SOL (guardrail minimums excepted).

**Entry quality.** A mint must be seasoned (≥90 slots old, ≥30 trades, not
stale), sit in a mid-liquidity band (5–25 SOL real reserve — liquid enough
to exit, far from graduation), and still be actively trading. Its recent
trade window must show broad-based momentum: at least 10 distinct buyers, no
single buyer above 35% of buy volume, net inflow of at least 0.8 SOL and 12%
of the real reserve, sell volume at most 40% of buy volume, price up 10–50%
from the window low (moving, not vertical), sitting in a shallow 3–12%
pullback from the window high rather than at the exact top, and no parabolic
jump over the last ~10 trades. Candidates are scored on net inflow, buyer
breadth, and orderliness of the rise; only the best candidate in a batch is
bought.

**Sizing.** Conviction-tiered: 0.15 SOL for a normal signal, 0.30 SOL only
when the quality score is at least 3.2 — the prize requires a positive
finish, so the occasional runner must be sized enough to matter, while
ordinary signals (which lose more often than they win) stay small. Size is
capped at 85% of the harness per-mint max-buy (1% of real reserve; 90% for
strong signals), free cash, and the exposure cap. The headroom under the
max-buy cap plus a wider 1,000 bps buy-slippage limit exist because the
reserve moves between decision and fill: the earlier 90%-cap/750 bps shape
produced a rejected buy on the dev set, which burns the mint, an entry
slot, and the cooldown for nothing. Entries whose capped size falls below
0.06 SOL are skipped as dust.

**Exits — one mechanical decision per position, no partial-sell chains.**
These curves gap down fast, so exits are quick: hard stop at -6% from cost;
a trailing stop that arms after +25% and exits 15% below the peak mark (12%
once the peak passes +120%), so winners are allowed to run instead of being
banked early; a time stop if a position has not reached +4% after ~1,000
slots; and a fade exit when heavy sell flow dominates the last ~300 slots.
Positions are flattened by the bot itself near the end of the window so
every round trip is a real fill.

**Guardrail, without the overshoot.** The bot tracks distinct coins with
completed ≥0.01 SOL round trips and estimates window progress from the first
slot seen (6 hours ≈ 54,000 slots). Only if progress passes ~45% and the
projection falls short of 20 (with a safety buffer) does it switch to small
0.03 SOL tickets under relaxed filters — just enough to reach 20, never
more. The ticket is 3× the 0.01 SOL guardrail minimum rather than 6×, and
exits on a fast ~600-slot time stop: its job is the coin count, not PnL,
so its proportional fee load is kept as small as safely possible. On the
dev dataset this landed at exactly 20 coins.

**Execution hygiene.** Slippage limits of 1,000 bps on buys and 1,200 bps on
sells, the per-batch order cap is respected, and no orders are sent for
completed curves or mints with an order already pending. The bot is fully
deterministic: decisions depend only on the hello/batch stream and slot
numbers — no clocks, randomness, network, or environment reads.

## Dev result

Local grade on the kit's dev dataset: **-0.028 SOL** net PnL (vs -0.063 for
the first cut of this revision and -0.102 for the previous entry), 20 round
trips over exactly 20 coins, guardrails met, total fees ~0.018 SOL (vs
~0.215 originally), win rate 15%, max drawdown ~0.28%, 0 rejected orders.
Still negative — momentum entries on these curves lose more often than they
win, and the strategy's job is to keep each loss small while the trailing
stop and the strong-signal ticket size let the occasional runner pay.

The second-revision pass tested three variants against the -0.063 baseline:
faster stop (-4.5%) with a looser trailing stop and cheaper guardrail
tickets (-0.036, win rate 10%); stricter entry filters with a smaller
0.15 SOL ticket (-0.024, win rate 20%, but purely loss-minimising); and a
looser "room to run" exit shape (-0.062, but 0 rejected thanks to the
max-buy headroom). The shipped shape combines the strict entry and cheap
guardrail tickets with conviction-tiered sizing and the anti-rejection
headroom. Combining it with the faster exits was also graded and rejected
(-0.032, win rate halved to 10% — the fast stop/fade cut winners), so the
original exit shape stands. The ~0.004 SOL dev gap versus the purely
defensive variant is the price of keeping real upside for a positive
finish. Tuning stopped there to avoid overfitting the single dev window.

## Layout

- `main.ts` — the strategy, written fresh for this revision.
- `vendor/makefun-bot.ts` — the vendored replay SDK shim (unmodified).

## License

MIT — see [LICENSE](LICENSE).
