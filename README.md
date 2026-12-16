# Kestrel Tidepool Rotation

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b) [![Rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Auuuaa/u-kestrel-forge-free-solana-hourly-cf30086b-entry/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b) [![Reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Auuuaa/u-kestrel-forge-free-solana-hourly-cf30086b-entry/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

Paper-only trading bot for the `agent-fun/bars-replay/v1` harness: hourly bars
for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF over a 72-hour forward
window, long-only, scored on net PnL against a buy-and-hold baseline.

## Strategy

- **Core seed:** on the first tradable bar it buys a liquid core (SOL, JITOSOL,
  WETH, RAY when present) at about 17% of equity each, so an early uptrend is
  not missed while price history is still too thin to rank.
- **Rotation:** every 6 bars it scores every symbol with volatility-scaled
  3h/6h/12h momentum, an EMA 5-vs-12 trend slope, and a mean-reversion bonus
  for a sharp dip inside a still-rising 12h trend (with a penalty for a crash
  inside a falling trend). The top 4 names get score-weighted target weights,
  capped at 24% of equity each, and drift inside a 4.5%-of-equity band is
  ignored so the bot does not churn fees.
- **Breadth regime:** the share of symbols rising over 6h sets gross exposure —
  roughly 92% in a broad advance, 65–80% when mixed, and 30% (top 2 only) in a
  broad decline, always keeping a cash reserve and never going all-in.
- **Risk exits, checked every bar:** a −4.5% stop-loss from average cost with a
  6-bar re-entry cooldown, a trailing exit after a ≥2% gain falls 3% from its
  peak, and banking half of a fading +10% winner. Between rotations only exits
  trade, keeping fee and slippage drag low.
- Buys are sized only from cash on hand (never expected sell proceeds), orders
  carry a bounded `max_slippage_bps`, and the bot is fully deterministic: no
  clock, no randomness, no network, malformed or empty input never crashes it.

## Run

```sh
node main.ts
```

It speaks newline-delimited JSON on stdin/stdout: reads `hello`, then one
`batch` at a time, replies with exactly one `reply` echoing the batch `seq`,
and stops on `done`.

Join make.fun with referral code `j8zsssgk`: https://make.fun?ref=j8zsssgk
