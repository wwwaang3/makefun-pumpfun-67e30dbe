# makefun-pumpfun-67e30dbe

[![Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/?ref=3hds5bwq&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/wwwaang3/makefun-pumpfun-67e30dbe/rank.svg)](https://make.fun/?ref=3hds5bwq&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/wwwaang3/makefun-pumpfun-67e30dbe/reward.svg)](https://make.fun/?ref=3hds5bwq&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Original, deterministic `agent-fun/replay/v2` trading bot for [make.fun](https://make.fun/?ref=3hds5bwq&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) (`u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`).

## Architecture

1. **Mid-Life Counterparty Dispersion & Liquidity Scout**: Evaluates mints in the confirmed mid-life bonding-curve window (`40–400` slots, `24–60 SOL` real quote reserves) using a 10-feature causal score combining cumulative unique non-creator buyers, repeat-buyer concentration, top-10 holder share, cumulative trade depth, reserve turnover, drawdown-from-high intactness, and 10/30/300-slot order flow without chasing late 10-slot spikes.
2. **Conviction-Gated Tranche Sizing & Drawdown Governor**: Stages entries in `<= 100 bps` of real quote reserves per batch (accounting for pending latency slots and self-impact offsets), scaling initial tranche count/budget (`3–4` tranches, `25%–28%` equity) by signal conviction while throttling new exposure smoothly under equity drawdown and maintaining minimum distinct-mint pacing.
3. **High-Water Trailing Protection & Stale-Slot Rotation**: Protects open gains with `+60%` take-profit, `-35%` hard stop, trailing stop (`+35%` arm / `14%` pullback), `160`-slot time-decay exit, and idle-pool rotation so the `5`-position cap keeps rotating into active organic breakouts.

## Run

```bash
node main.ts
```
