# second-wave-sprinter

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/matthewchen0921/second-wave-sprinter/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/matthewchen0921/second-wave-sprinter/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness:
10 SOL of paper money on a 6-hour Pump.fun bonding-curve replay, ranked by
net PnL. Paper money only; no real funds are traded.

## Strategy

The first burst of a young coin is mostly noise once order latency and curve
fees are paid. This bot waits for the second wave: a coin 100–2000 slots old
with at least 6 SOL of real reserve where, over the last 60 slots, at least
14 distinct buyers brought in over 1 SOL net while the price drifted less
than 5%. Broad buying that has not yet moved the price is the entry signal.

- Stake capped at 0.10 SOL (and by the harness reserve cap), minimum
  0.011 SOL so round trips clear the 0.01 SOL guardrail; one entry per
  coin, no pyramiding, no leverage.
- Mechanical exits: −6% stop loss, trailing stop armed at +6% giving back
  at most 4% from the peak, 160-slot time stop.
- Dev-window grade (kit grader, process driver): net PnL +0.0349 SOL over
  95 round trips / 95 coins, win rate 40%, max drawdown 1.24%, guardrails
  met — against hold-cash 0 and equal-weight −0.0193 SOL, neither meeting
  the guardrails. The 90% interval is wide (−0.22..+0.36 SOL): one dev
  window is a small sample, not a promise.
- A pace guard relaxes the entry filter in two smaller-stake tiers if
  filled buys fall behind the pace needed for 20 round trips.

The bot is a pure function of the batches it has seen: no clock, randomness,
environment, or network.

## Run it

```sh
node main.ts
```

## Layout

- `main.ts` — the bot (Node 22, TypeScript run as-is).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte-for-byte.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=yg6b1b3z&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
