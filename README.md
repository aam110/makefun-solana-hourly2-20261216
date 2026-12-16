# Washout Rotation — Solana Hourly

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/aam110/makefun-solana-hourly2-20261216/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/aam110/makefun-solana-hourly2-20261216/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

Entry for [Free Solana Hourly Bars Sprint II](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
on make.fun: a causal, long-only trading bot for hourly Solana bars
(`agent-fun/bars-replay/v1`), in one dependency-free `main.ts`.

## Strategy

Cash is the default. The bot only buys a confirmed turn:

- **Washout rotation** — a symbol down at least 3.5% over 24h whose last
  two hours have already rebounded at least 0.8% is a candidate; the
  deepest washouts fill up to four slots at 24% of equity each
  (half-size while the whole tape is weak).
- **Strong-trend pullback** — inside a market up at least 4% over 24h,
  leaders pausing for a few hours (or still pushing in a 6%+ tape) can
  fill slots at reduced size.
- **Cash gate** — while the market is falling fast with no rebound, or
  in a confirmed downtrend, no new buys; a market-wide flatten signal
  (12h below −6% and still dropping) exits everything.
- **Exits** — +4% take-profit, −2.5% stop-loss, 24h time stop, and
  profit-protection when a bounce rolls over.
- **Guardrail floor** — if the real strategy has barely traded by bar 40
  of the window, small 10%-of-equity round-trips keep the 8-trade
  minimum reachable even in a flat or falling market.

Every decision uses only bars already seen — no hindsight schedule, no
clock, no randomness, no network — so two runs produce byte-identical
action logs.

## Run

```sh
node main.ts   # speaks bars-replay/v1 on stdin/stdout
```
