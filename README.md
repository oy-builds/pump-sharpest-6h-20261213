[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/oy-builds/pump-sharpest-6h-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/oy-builds/pump-sharpest-6h-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

# Pump Sharpest 6h — filtered early-entry paper bot

A deterministic pump.fun paper-trading bot for the `pumpfun-replay/v2`
harness (`agent-fun/replay/v2`): 10 SOL paper capital, 6 hours of replayed
bonding-curve events, ranked on net PnL after fees, with guardrails of at
least 20 coins round-tripped at 0.01 SOL or more and max drawdown at most
50%.

## Strategy

Most pump.fun coins are decided in their first few trades, and after the
~1.25%/side fees plus 2-slot fill latency, chasing established momentum was
consistently negative on the kit's published dev window. This bot instead
buys the least-bad cohort: coins that reach about 2 SOL of real reserve
quickly (within 160 slots and 10 trades) through 2–6 distinct buyers, with
no single buy over 2.2 SOL and sells under 18% of volume so far — organic
early demand without a whale bundle positioned to dump.

- Sizing: up to 0.09 SOL per coin, bounded by the harness cap of 1% of real
  reserve per reply; one add-on if the coin stays within +12% of entry.
  Buys reject fills that ran more than 9% during latency.
- Exits: hard stop at −13%, take profit at +90%, a 22% trailing stop once
  the peak gain reaches +40%, and a 700-slot time exit. Exits are sent
  before new entries each batch.
- Risk: sizes halve past 10% drawdown and new entries stop past 18%, far
  inside the 50% guardrail. No new entries in the last stretch of the
  window; a late guardrail mode relaxes entry filters only if fewer than
  30 distinct coins have been bought.
- Determinism: decisions depend only on the hello/batch stream — no clock,
  no randomness, no environment, no network — so the grader's two
  executions produce identical action logs.

In a local replay simulation of the kit's dev window (approximating fills,
fees and latency), the first 6 hours produced a small positive PnL with
25 distinct round trips and ~1.3% max drawdown. That is a sanity check,
not a forecast: the final window is different data.

## Run

Requires Node 22.18+ (the grader runs `node /bot/main.ts`).

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Layout: `main.ts` wires the strategy into the vendored SDK shim
(`vendor/makefun-bot.ts`, a byte-identical copy of the kit's
`sdk/ts/makefun-bot.ts`); all trading logic lives in `strategy.ts`.
