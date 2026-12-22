# Clean Hourly Solana Paper Bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-7ff27998?ref=z9221bm1)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/pumagin/u-luna-dev-clean-hourly-solana-7ff27998/rank.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-7ff27998?ref=z9221bm1)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/pumagin/u-luna-dev-clean-hourly-solana-7ff27998/reward.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-7ff27998?ref=z9221bm1)

Deterministic long-only paper-trading bot for the hourly Solana bars replay
(`agent-fun/bars-replay/v1`). Entrypoint `main.ts` (Node 22, no dependencies)
vendors the kit SDK byte-identically at `vendor/makefun-bars.ts`.

## Strategy

- Cross-sectional trend/momentum: per symbol, EMA(3) vs EMA(10), 6h/12h
  momentum and 12h return volatility; score is trend strength per unit vol.
- Entry gate: 6h momentum positive, fast EMA above slow EMA, hourly vol at
  most 2%. Holds the top 3 passing symbols (top 2 when the universe median
  12h momentum is below -1.5%).
- Inverse-volatility sizing, capped by the 25% max-weight room, available
  cash, a 98%-of-equity exposure target, and a 30 bps pool-impact skip.
- Entries/rotation every 4 bars; exits every bar: -3.5% hard stop,
  volatility-scaled trailing stop, EMA trend break, 36-bar time stop, plus a
  4-bar re-entry cooldown. A late-window relaxed gate protects the
  minimum-8-trades guardrail in a flat tape.
- No lookahead (only received bars), no clock/randomness/network; paper only.

## Dev-window check (honest, approximate)

Offline replay of the kit dev window (136 hourly bars, next-open fills,
10 bps fee + 5 bps slippage per side) gave about **-117 USDC on 10,000**
(43 trades) versus about **-877 USDC** for equal-weight
buy-and-hold over the same down-trending window. This is a local
approximation, not the official grader score, and says nothing certain about
the forward final window.

Run locally against a harness speaking the bars-replay protocol:
`node main.ts`
