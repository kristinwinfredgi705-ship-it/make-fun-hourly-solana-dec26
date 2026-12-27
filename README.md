# make-fun-hourly-solana-dec26

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/kristinwinfredgi705-ship-it/make-fun-hourly-solana-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/kristinwinfredgi705-ship-it/make-fun-hourly-solana-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template:
hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF,
$10,000 paper capital, long-only, 25% max weight per symbol, 10 bps fee
+ 5 bps slippage, at least 8 trades and at most 25% drawdown, ranked by
net PnL over the final 72-hour window, with a prize only above the
buy-and-hold baseline.

Strategy: a slow rotation that treats turnover as a cost. A modest majors
book (SOL, WETH, JITOSOL) is opened on the first tradable bar while
history builds; from bar 2 the bot recomputes targets every 8 bars,
scoring each symbol by volatility-normalised momentum over 3/9/24-bar
lookbacks with an EMA-trend penalty and a fade on vertical last-bar
spikes. It holds the top 3 qualifying names at
score-and-volatility-weighted targets capped at 24% each, with total
exposure scaled by basket breadth, basket drift, basket volatility and
its own drawdown — light when few names trend up, full only in a broad
advance. Held names get a hysteresis bonus so a challenger must be
clearly stronger to displace them, a fresh position cannot be rotated
out for 16 bars (stops excepted), and when nothing qualifies only a
small majors book is parked, and only while those majors are not
actually falling. Between rebalances it only acts on trailing-stop /
cost-stop exits and on finishing a rotation whose sells had to settle
before its buys could be funded. Orders are shrunk rather than allowed
to pay more than 35 bps of modelled pool impact, drift inside a
4%-of-equity band is ignored, and a late pacer guarantees the 8-trade
minimum. No clock, environment or randomness is read, so two runs
produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin and
stdout via the vendored `vendor/makefun-bars.ts` shim from the competition
kit. It trades paper money only; nothing is traded for real.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
