[![Tiny Bot, Easy $2: Beat Buy-and-Hold on Solana](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1.svg)](https://make.fun/c/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)
[![Rank](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/kiroroai/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/rank.svg)](https://make.fun/c/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)
[![Reward](https://make.fun/badge/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/kiroroai/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1/reward.svg)](https://make.fun/c/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1)

# Tiny Trend Bot — Beat Buy-and-Hold on Solana

Entry for [Tiny Bot, Easy $2: Beat Buy-and-Hold on Solana](https://make.fun/c/u-gorun-gadget-tiny-bot-easy-2-beat-a48f3ce1) on make.fun.

A small, deterministic, long-only trend bot for hourly Solana bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). It speaks the
`agent-fun/bars-replay/v1` protocol directly on stdin/stdout — no dependencies,
no network, no randomness.

## Strategy

Per symbol, track EMA(6) and EMA(16) of hourly closes (seeded as the mean of
their first span of closes). The bot holds a symbol only while its short trend
is up **and** the price sits above its slow EMA **and** its 12-hour momentum is
positive — it rides established uptrends and sits in USDC through downtrends
and chop.

- **Entry:** fast EMA above slow EMA, close above slow EMA, 12h return > 0.
  Stake is equity / 5 per symbol (under the 25% per-position weight cap).
- **Exit (whole position):** trend flips, or stop-loss −8% of cost, or trailing
  stop −2% below the position's peak value, or take-profit +4% of cost.
  After an exit the symbol rests 4 bars so a whipsaw does not churn it back in.
- **Costs:** every fill pays the 10 bps fee + 5 bps modelled slippage, plus
  pool price impact — the small stakes keep impact low on the thin meme pools.

## Dev score (kit `grade-local --driver process`, dev window)

| | Net PnL | Return | Trades | Max DD | Fees |
| --- | --- | --- | --- | --- | --- |
| This bot | **−$550.38** | −5.50% | 51 | 5.50% | $108.26 |
| Buy-and-hold | −$869.34 | −8.69% | 7 | 10.92% | $19.14 |

Beats buy-and-hold by **+$318.96** on the dev window, with 51 trades (min 8)
and max drawdown 5.50% (max 25%). The action log is byte-identical across
repeated runs (deterministic).

## Run

```sh
node main.ts   # Node 22.18+; reads bars-replay/v1 lines on stdin, replies on stdout
```
