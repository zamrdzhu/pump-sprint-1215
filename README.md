# pump-sprint-1215

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zamrdzhu/pump-sprint-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zamrdzhu/pump-sprint-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for pump.fun bonding curves, entered
in the make.fun competition above (`pumpfun-replay/v2`, ranked by net
PnL over a six-hour replay). Paper money only: the harness replays
recorded chain events, the bot answers each slot batch with orders,
and no real funds ever move.

## Strategy

Orders land a few slots after they are decided, so a move contained in
one slot is gone before an order can fill. The bot therefore only
trades buying pressure that has already persisted for hundreds of
slots:

- **Core lane (about 0.28 SOL, scaled by signal strength and capped
  by the per-order reserve cap):** coins 250–7500 slots old with
  10–45 SOL of real reserve — liquid, but well short of the roughly
  85 SOL graduation zone — trading within 7% of their peak reserve,
  with trailing-360-slot buy volume at least 3.2x sell volume and at
  least 2.2 SOL, from 9+ distinct buyers, no single buyer over 60%
  of the buy volume, and no heavy net outflow in the last 90 slots.
- **Pace lane (minimum 0.012 SOL):** the same shape with looser
  thresholds, switched on only while the count of distinct coins
  round-tripped lags the pace needed to clear the 20-coin guardrail
  inside six hours.
- **Exits are mechanical:** take-profit, stop-loss, a trailing exit
  once a position has run, a time stop, stall and inactivity exits, a
  flow-reversal exit when recent selling overwhelms buying against a
  position that is not comfortably green, and a final flatten near
  the end of the six-hour window so round trips complete. At most
  five positions open at once, a cooldown after selling a coin, and
  at most two buys of the same coin.

Candidates are ranked by demand breadth (buy/sell ratio, distinct
buyers, reserve depth, recent net flow) so scarce position slots go
to the broadest persistent pressure first. Stakes always respect the
harness per-order cap as a share of the coin's real reserve. The bot
reads no clock, randomness, or environment: two runs on the same
replay produce byte-identical orders.

## Run / grade

The entrypoint is `main.ts` (Node 22+, TypeScript run as-is), speaking
the replay wire protocol on stdin/stdout. Grade it locally with the
competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

The dev window is one small sample, so the strategy favours broad,
persistent flow over fitting any single coin in it.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ta9jpaag&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
