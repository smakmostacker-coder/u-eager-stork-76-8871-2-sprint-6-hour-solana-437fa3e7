# Sprint Scalper — 6-Hour Solana Memecoin Paper-Trading Bot

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/smakmostacker-coder/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/smakmostacker-coder/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Entry for **"$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot"**
(`u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7`): a bot that trades
10 SOL of paper money on a 6-hour replay of Solana memecoin (pump.fun
bonding-curve) data. Places go by net PnL in SOL; the bot must beat holding
cash (PnL > 0 after fees).

## Strategy

Momentum scalper, one small bet per coin:

- **Enter** a young coin only on a sharp early pump — price up ≥ 12% over its
  last 3 trades, at least 6 trades seen, real SOL reserves ≥ 8 SOL.
- **Size**: 0.08 SOL per position (capped at 0.8% of the coin's real reserves,
  floored at 0.012 SOL so every round trip clears the 0.01 SOL guardrail),
  at most 5 open positions, one round trip per mint, at most 32 entries per run.
- **Exit fast**: take profit at +8%, stop loss at −5%, trailing exit at −5%
  from the peak since entry, hard time exit after 1,200 slots (~8 minutes).
  Sells use a 20% slippage allowance so a stop-loss fills during a dump instead
  of being rejected and riding it down. A rejected sell is retried next batch;
  nothing is held into the end of the window.
- **Deterministic**: every decision comes from the replay stream only — no
  clock, no environment, no randomness — so the two harness executions produce
  identical action logs.

## Files

- `main.ts` — the bot (Node 22 TypeScript, stdlib only, no network).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` wire shim.
- `LICENSE` — MIT.
