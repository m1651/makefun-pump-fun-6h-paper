# Pump.fun 6H Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/m1651/makefun-pump-fun-6h-paper/rank.svg)](https://make.fun/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/m1651/makefun-pump-fun-6h-paper/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). It trades 10 SOL of paper money
on a 6-hour replay of pump.fun bonding-curve events. Paper money only; no
real funds are traded.

## Strategy

An early-lift sniper on bonding-curve prices (virtual SOL reserves divided
by virtual token reserves):

- **Entry** — buy a coin that is still young (2–8 trades) whose price has
  already lifted at least 5% off its launch level but no more than 30%,
  is still rising on the latest trades, and whose last 6 trades are
  mostly buys (at least 5 of 6) — real buying pressure, not a single
  print. This buys into coins other traders are already pushing up,
  before the early move is over.
- **Exits** — every position is sold in full on the first of: +35%
  take-profit, −8% stop-loss, −8% trailing stop from its peak, or a
  1,500-slot (~10 minute) hard time exit.
- **Sizing** — 0.1 SOL per buy, at most 5 open positions, at most 100 bps
  of a coin's real SOL reserve per order, and a 600-slot cooldown before
  re-entering a coin just exited. Small identical stakes and fast exits
  let capital recycle across many coins.

## Determinism

Every decision is a pure function of the replay state (slot numbers and
reserve ratios). The bot reads no clock, no environment and no randomness,
so the two sandbox executions produce byte-identical action logs.

## Dev-window result

On the kit's dev window: net PnL +0.0148 SOL, 64 round trips over 64
coins, 26.6% win rate, 1.67% max drawdown. Guardrails met (64 coins with
round trips of at least 0.01 SOL, drawdown well under 50%).

## Layout

- `main.ts` — the bot (Node 22, TypeScript run as-is, no dependencies).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, copied
  byte-identical from the kit's SDK.
- `LICENSE` — MIT.

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
