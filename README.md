# Pump.fun 6h Paper Sprint — recovery-breakout bot

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds.

## Strategy

**Recovery breakout, one entry per coin, no pyramid.** A curve is bought once
when it has dipped at least 12% from its 180-slot high and then climbed back
*above* that high, with fresh net buying (net inflow over the last 20 trades,
at least 3 distinct buyers, last trade a buy) and at least 240 slots since its
creation. Position: 0.12 SOL. Exits: take profit +35%, stop loss −15%, trailing
stop 20% armed at +15%, max hold 900 slots. Guardrail probes (0.011 SOL round
trips on the most liquid curve) keep the run above 20 distinct coins.

The bot is a pure function of the batches the harness sends: no clock, no
environment, no randomness — the two graded executions produce byte-identical
action logs.

## Measured on the kit dev window (24h, 02–03 Nov 2026)

- Net PnL **−0.0146 SOL**, 42 fills, 21 coins, 21 trips, max drawdown 0.0015,
  −0.0245 SOL at 2x fees.
- House pilots on the same window: momentum −9.387 SOL, sniper −0.489 SOL,
  hold-cash 0 SOL. The dev window punishes every buy-and-hold mechanism, so
  this entry is built for capital preservation plus the guardrails, positioned
  for the fresh 6-hour final window.

## Run

The grader runs `node /bot/main.ts` (Node 22.18+). Local backtest with the
kit's engine (from the campaign directory, not shipped here):

```
node tools/backtest.ts
```

## Files

- `main.ts` — wiring: `runBot(createStrategy(DEFAULT_PARAMS))`
- `strategy.ts` — the strategy (fresh code; the SDK shim is vendored)
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, byte for byte
