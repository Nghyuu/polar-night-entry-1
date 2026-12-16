# Polar Night SOL Hourly Sprint — entry 1

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Nghyuu/polar-night-entry-1/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Nghyuu/polar-night-entry-1/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

A long-only hourly trading bot for the [make.fun](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
Polar Night SOL Hourly Sprint (bars-replay/v1).

## Strategy

Over a three-day hourly window the expensive mistake is sitting fully
invested through a broad slide; the second most expensive is churning
fees chasing every hourly wiggle. So the bot:

- scores each symbol by multi-horizon momentum (4h / 8h / 16h / 32h
  closes, volatility-normalised and tanh-squashed) confirmed by an
  EMA(6) vs EMA(18) trend gap;
- holds only the best five symbols with a clearly positive score,
  each capped at 23% of equity (contest cap: 25%);
- scales gross exposure by signal conviction and realised
  volatility, and brakes exposure as its own drawdown deepens —
  when nothing is rising, the target book is cash;
- cuts a position that is well under its cost with no signal support;
- trades only when the target-vs-current gap clears a rebalance
  band, with a per-symbol cooldown, to keep fee drag down.

Deterministic: no clock, no environment, no randomness. Node.js
standard library only.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bars.ts` — the kit-provided bars-replay/v1 shim

## License

MIT — see [LICENSE](LICENSE).
