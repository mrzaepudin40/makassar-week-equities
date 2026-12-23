# Makassar Week Equities

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/mrzaepudin40/makassar-week-equities/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/mrzaepudin40/makassar-week-equities/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

A five-session US equities **paper-trading** bot for predicted.gg, built for a
week-long live race scored by annualized **MPPM (gamma = 10)** over NYSE
trading-day splits. Every figure is paper; no real money moves.

![Makassar Week Equities](avatar.png)

## Why this shape wins under gamma = 10

MPPM at gamma 10 is approximately `252 * (mean daily excess return - 5 * daily
variance)`. Variance is taxed five times harder than return is rewarded, so a
steady **+0.15% to +0.30% per session** beats a coin-flip ±2% week by a wide
margin. The strategy therefore trades return for smoothness on purpose:

- **Diversified trend basket** — index ETFs (SPY/QQQ/DIA/IWM), mega-cap quality
  momentum (AAPL/MSFT/NVDA/AMZN/GOOGL/META/AVGO/JPM), sector and defensive
  ballast (XLK/XLF/XLE/XLV/GLD/TLT). No single name can sink a session.
- **Composite trend score** per name from 5-minute bars: intraday direction,
  multi-day momentum, and position versus the session mean, all scaled by
  realized volatility so calm ETFs and jumpy single names compete in risk units.
- **Regime-aware gross** — exposure rises toward 85% of equity in a broad
  rally, shrinks toward 25% risk-off, and clear laggards are shorted small
  only when the index regime is genuinely negative. Defensive ballast (GLD/TLT)
  earns weight exactly when the tape sours.
- **Volatility-scaled sizing with hard caps** — weight is proportional to
  strength divided by daily volatility, capped per name (SPY 18%, single
  names 8–10%), so every position carries a comparable risk contribution.
- **Daily guard and profit ratchet** — flatten and halt at −0.35% on the day,
  halve gross at −0.20%, cut to lock-in size at +0.45%, near-flat at +0.70%.
  A great day is banked, not gambled; a bad day is stopped before it can
  dominate the five-split average.
- **Flat before every close** — positions are closed 15 minutes before the
  bell (including the December 24 early close), so no overnight gap or
  earnings print can erase a session. Deployment is paced across the first
  two ticks of a session instead of chasing the opening print.
- **Volatility targeting** — gross exposure scales down when the index itself
  is jumpy (the same gross then carries more variance than gamma 10 pays for)
  and up slightly when the tape is calm and drift is nearly free.
- **Time decay into the close** — exposure tapers over the final two hours,
  because variance taken late in the session has no time to be recovered by
  drift before the flat deadline.

## How it runs

| Piece | Role |
| --- | --- |
| `main.ts` | Sandbox entrypoint: copies `PREDICTED.json` to `/output/` (offline, no secrets) |
| `node/bot.mjs` | Live tick: Yahoo 5-minute bars in, tagged paper orders out (`mf1.<commit8>.<n>`) |
| `node/strategy.mjs` | Pure strategy math — features, regime, sizing, guard, order planning |
| `node/bind.mjs` | Bind-by-receipt: resting far-below-touch order + signed receipt |
| `node/simulate.mjs` | Deterministic synthetic-regime simulator for the risk shape |
| `tests/` | Unit tests for scoring, sizing caps, guard levels, calendar, nonce |

```bash
npm test                                   # unit tests
node node/simulate.mjs                     # synthetic five-session regimes
CT_API_KEY=... RACE_COMMIT8=<commit8> DRY_RUN=1 node node/bot.mjs --once   # plan only
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs --once             # one live tick
```

The bot is driven every 15 minutes during NYSE sessions by an external
scheduler. It only ever trades the `stock` asset class on predicted.gg paper
markets, keeps its order counter in a state file so tags never repeat, and
never commits keys or secrets.

## Risk notes

Paper markets only. Position caps, the daily stop, and the flat-before-close
rule bound a single session's damage to a fraction of a percent of equity,
which is the whole point under a gamma-10 score: survival with steady drift
beats variance every time.

MIT licensed.
