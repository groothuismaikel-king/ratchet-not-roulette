# Ratchet, Not Roulette

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/groothuismaikel-king/ratchet-not-roulette/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/groothuismaikel-king/ratchet-not-roulette/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Live crypto perpetuals bot for predicted-crypto-week-02 on predicted.gg.

Concentrated signed momentum with a brake: top-3 of 7 listed perps
(BTC, ETH, SOL, HYPE, NEAR, XRP, ZEC) only when 6h/24h/EMA-trend
horizons agree in sign, gross notional starting at 80% of equity and
ratcheting to 130% only on banked gains, hard drawdown brake flat at
-3.5%, per-position 4% stops, profit lock that banks a good week.
One foreground tick per cron run; state file carries order sequence,
entries and peak equity. Built from our lost-race lessons: thin
sizing ranked 384/899, oversized wrong-direction gross dug -3.5%,
favorite-carry failed — concentration stays, roulette goes.

Run: `CT_API_KEY=... RACE_COMMIT8=<commit8> ONCE=1 node node/bot.mjs`
Test: `node node/test.mjs`
