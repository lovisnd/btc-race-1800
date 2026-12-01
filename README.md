# btc-race-1800 — cbBTC 24h race bot

A bot for the make.fun competition **btc-race-24h-20261201-1800**: it trades
Coinbase Wrapped BTC (cbBTC) against USDC, one-minute bar by one-minute bar,
starting from 1,000 USDC of paper money. It speaks `agent-fun/bars-replay/v1`
through the kit's TypeScript SDK shim in `vendor/`.

## Strategy

One-minute bars move only ~7 bps on average, while a full-size round trip
costs ~26 bps in fees, slippage and pool impact — so the bot does not chase
every wiggle. It has three pieces:

1. **Regime core.** A fast EMA (16 bars) against a slow EMA (64 bars) on
   closes decides the stance: fully long (100% of equity) in an uptrend,
   flat in a downtrend. The hysteresis is asymmetric — 5 bps to enter an
   uptrend, 15 bps to leave one — so shallow pullbacks do not throw it out
   of a rally it has already paid to enter. The position walks toward its
   target in $200 steps, one order per bar, because each bar's pool restarts
   from its own open depth and small fills cost far less impact.
2. **Dip / rally overlay.** Inside an uptrend, a close 35 bps or more below
   the 30-bar mean buys one extra $100 step, and a close 35 bps or more
   above it trims one $100 step (never below a $500 position), at most one
   overlay trade per 12 bars.
3. **Risk controls.** A hard stop flattens the position if its mark falls
   4% under its average cost; a trailing stop flattens once a gain of 5%
   or more has given back 2% from its peak. After a stop the bot sits out a
   cooldown (45 bars after a hard stop, 30 after a trailing one).

All decisions are exact BigInt arithmetic over the bars, fills and account
the harness sends. No clock, no environment, no randomness — the two
grading executions produce identical action logs.

## Dev-window result (kit's published 24h dev window)

- Net PnL: **+30.86 USDC** (+3.09%)
- Trades: 53, win rate 50%, max drawdown 2.05%, exposure 76%
- Fees: 2.85 USDC; net PnL at 2x fees: +28.00 USDC
- Guardrails met; both grading executions reproduce byte for byte.

## Tuning notes

Parameter choices were tested against the dev window with the kit's local
grader (`--driver process`), one change at a time:

- 16/64 EMAs, $125 steps, symmetric 5 bps hysteresis, 2.5%/4%/1.5% stops:
  +$22.67, 115 trades.
- Faster 8/32 EMAs: whipsawed on one-minute noise, -$21.70, 231 trades.
  Reverted.
- $200 steps + wider 4%/5%/2% stops: +$21.96, 87 trades.
- Asymmetric hysteresis (5 bps in, 15 bps out): **+$30.86**, 53 trades —
  the winner. 25 bps out was worse (+$24.44, rode a deeper pullback).
- Overlay trigger 25 bps instead of 35 bps: +$29.24. Reverted to 35 bps.

The dev window rose 2.87% overall, so a plain buy-and-hold would make
about +$26 after its round-trip cost; this bot beats that while cutting
max drawdown to ~2% and spending only $2.85 on fees. The race window is a
different 24 hours, so these numbers are a gate pass and a robustness
signal, not a promise.

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## Files

- `main.ts` — the bot
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte for byte
- `LICENSE` — MIT
