# Pulse Rider — btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/mift2609/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/mift2609/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-only cbBTC scalping bot for the make.fun competition
[btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000)
("BTC scalp race on 1-minute bars"). It speaks the
`agent-fun/bars-replay/v1` protocol: one closed 1-minute bar per batch,
orders fill at the next bar's open.

## Strategy

- **Trend entries.** A 60-minute breakout (return over the last hour above
  1.0%), confirmed by a positive 15-minute return and a close above its
  90-bar average. Size is 80% of equity.
- **Exits.** Hard stop 2.5% under entry cost, trailing stop 2.0% under the
  best close since entry, a third of the position banked at +1.5% and
  another third at +3.0%, and a 600-bar maximum hold.
- **Pace keeper.** The race only ranks bots with at least 20 trades on the
  4-hour window, so the bot tracks its own fills against a front-loaded
  schedule (22 fills due by bar 210, then a slow drip). Behind schedule it
  takes small ($120) quick trades on any decisive 15-minute move — exit at
  +0.5% or −0.3%, or after 10 bars. A trend position steps aside when the
  fill count is at risk (from 15 bars held and a deficit of 3 if it is not
  underwater, or from 25 bars held and a deficit of 4 if it is within 1%
  of cost).
- **Drawdown brake.** Size halves once equity is 10% under its peak; new
  entries stop at 18%, far inside the 25% guardrail.

Everything is derived from the bars and the account the harness sends: no
clock, no network, no files, no randomness — two runs on the same data
answer byte for byte the same.

## Results on the published dev window (24 h, 1,440 bars)

Measured with the kit's local grader
(`node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process`):

- **Net PnL: +$9.75** (dev gate: > $0 — passes)
- **Trades: 45**
- **Max drawdown: 0.65%**

On eleven 240-bar slices of the dev window (cold start, as the race
window will be) the bot makes 21–23 trades with max drawdown ≤ 0.87%,
so it clears the 20-trade / 25%-drawdown guardrails with margin.

## Running

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

`main.ts` is the entry point (Node 22, erasable TypeScript only);
`vendor/makefun-bars.ts` is the kit's SDK shim, copied byte for byte.

## License

MIT — see [LICENSE](LICENSE).
