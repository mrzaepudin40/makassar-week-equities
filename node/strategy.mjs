// Makassar Week Equities — pure strategy math (no I/O, fully unit-tested).
//
// Objective: maximize annualized MPPM(gamma=10) over five NYSE daily splits.
// MPPM ~= 252 * (mean daily excess return - 5 * daily variance), so the design
// targets a steady +0.15%..+0.30% per session at low variance instead of
// lottery swings: a diversified, trend-gated basket, volatility-scaled sizing,
// hard per-name caps, a daily loss guard, and flat before every close so no
// overnight gap can erase a session.

export const UNIVERSE = [
  // Broad index ETFs (core beta, lowest variance per unit of drift)
  { symbol: 'SPY', cap: 0.18, beta: 1.0 },
  { symbol: 'QQQ', cap: 0.16, beta: 1.15 },
  { symbol: 'DIA', cap: 0.12, beta: 0.9 },
  { symbol: 'IWM', cap: 0.10, beta: 1.1 },
  // Mega-cap quality momentum names
  { symbol: 'AAPL', cap: 0.10, beta: 1.1 },
  { symbol: 'MSFT', cap: 0.10, beta: 0.95 },
  { symbol: 'NVDA', cap: 0.09, beta: 1.6 },
  { symbol: 'AMZN', cap: 0.09, beta: 1.1 },
  { symbol: 'GOOGL', cap: 0.09, beta: 1.05 },
  { symbol: 'META', cap: 0.08, beta: 1.25 },
  { symbol: 'AVGO', cap: 0.08, beta: 1.35 },
  { symbol: 'JPM', cap: 0.08, beta: 1.05 },
  // Sector / defensive ballast
  { symbol: 'XLK', cap: 0.10, beta: 1.15 },
  { symbol: 'XLF', cap: 0.08, beta: 1.0 },
  { symbol: 'XLE', cap: 0.08, beta: 0.85 },
  { symbol: 'XLV', cap: 0.08, beta: 0.7 },
  { symbol: 'GLD', cap: 0.10, beta: 0.15 },
  { symbol: 'TLT', cap: 0.08, beta: -0.25 },
];

export const CONFIG = {
  grossTarget: 0.62,        // fraction of equity deployed when trend is neutral-positive
  grossMin: 0.25,
  grossMax: 0.85,
  minTradeFrac: 0.012,     // ignore rebalances smaller than 1.2% of equity (fees/noise)
  maxOrdersPerTick: 8,
  dayStopFrac: -0.0035,    // flatten and halt for the day at -0.35%
  daySoftFrac: -0.002,     // halve gross at -0.20%
  profitLockFrac: 0.0045,  // cut gross to lock-in size at +0.45%
  profitFlatFrac: 0.007,   // near-flat at +0.70%: a great day is banked, not gambled
  lockGross: 0.25,
  flatGross: 0.08,
};

export function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

export function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

/** Annualized MPPM(gamma) over daily returns, exactly as the scorer defines it. */
export function mppm(dailyReturns, gamma = 10, rfDaily = 0.000106, periodsPerYear = 252) {
  if (!dailyReturns.length) return 0;
  const g = dailyReturns.map((r) => ((1 + r) / (1 + rfDaily)) ** (1 - gamma));
  return (periodsPerYear / (1 - gamma)) * Math.log(mean(g));
}

/**
 * Score one symbol from its 5-minute closes.
 * bars: [{t, close}] ascending, spanning up to 5 sessions; todayStartIdx marks
 * the first bar of the current session. Returns trend features in return units.
 */
export function features(bars, todayStartIdx) {
  const closes = bars.map((b) => b.close).filter((c) => Number.isFinite(c) && c > 0);
  if (closes.length < 20) return null;
  const price = closes[closes.length - 1];
  const today = closes.slice(Math.max(0, todayStartIdx));
  const dayOpen = today[0] ?? price;
  const intraday = today.length ? price / dayOpen - 1 : 0;
  const vwapProxy = today.length ? mean(today) : price;
  const vsMean = price / vwapProxy - 1;
  const lookback = Math.min(closes.length - 1, 78 * 4); // ~4 sessions of 5m bars
  const momentum = price / closes[closes.length - 1 - lookback] - 1;
  const rets = [];
  for (let i = Math.max(1, closes.length - 156); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const vol5m = stdev(rets);
  const dailyVol = vol5m * Math.sqrt(78);
  // Composite trend score: intraday direction dominates, multi-day trend and
  // position versus the session mean confirm. Scaled by volatility so a calm
  // ETF and a jumpy single name are compared in risk units.
  const raw = 0.5 * intraday + 0.3 * momentum / 4 + 0.2 * vsMean;
  const score = dailyVol > 0 ? raw / Math.max(dailyVol, 0.004) : 0;
  return { price, intraday, momentum, vsMean, dailyVol, score };
}

/** Market regime from index ETFs: -1 (risk-off) .. +1 (risk-on). */
export function regime(featureMap) {
  const spy = featureMap.get('SPY');
  const qqq = featureMap.get('QQQ');
  if (!spy || !qqq) return 0;
  const blend = 0.6 * spy.score + 0.4 * qqq.score;
  return Math.max(-1, Math.min(1, blend / 0.6));
}

/**
 * Target weights (fraction of equity, signed) for every universe symbol.
 * Long the strongest positive trends, short only clear laggards when the
 * regime is negative, always inside per-name caps and the gross budget.
 */
export function targetWeights(featureMap, cfg = CONFIG, opts = {}) {
  const reg = regime(featureMap);
  let gross = cfg.grossTarget + 0.23 * Math.max(0, reg) - 0.2 * Math.max(0, -reg);
  // Volatility targeting: when the index itself is jumpy, the same gross
  // carries more variance than gamma=10 will pay for, so scale down; when the
  // tape is calm, a little extra gross is nearly free drift.
  const spyVol = featureMap.get('SPY')?.dailyVol;
  if (spyVol > 0) {
    const volScale = Math.max(0.55, Math.min(1.15, 0.008 / spyVol));
    gross *= volScale;
  }
  // Time decay: variance taken in the last hour has no time to be recovered
  // by drift before the flat deadline, so exposure tapers into the close.
  const mins = opts.minutesToClose;
  if (Number.isFinite(mins)) {
    if (mins <= 30) gross *= 0.45;
    else if (mins <= 60) gross *= 0.7;
    else if (mins <= 120) gross *= 0.88;
  }
  const budget = Math.max(cfg.grossMin * 0.4, Math.min(cfg.grossMax, gross));

  const rows = [];
  for (const u of UNIVERSE) {
    const f = featureMap.get(u.symbol);
    if (!f) continue;
    // Defensive ballast earns weight when the regime sours, even with a flat tape.
    const defensiveBoost = (u.symbol === 'GLD' || u.symbol === 'TLT') && reg < 0 ? -reg * 0.35 : 0;
    rows.push({ ...u, f, strength: f.score + defensiveBoost });
  }
  const longs = rows.filter((r) => r.strength > 0.05).sort((a, b) => b.strength - a.strength);
  const shorts = reg < -0.15
    ? rows.filter((r) => r.strength < -0.45 && r.beta > 0.8).sort((a, b) => a.strength - b.strength).slice(0, 3)
    : [];

  const weights = new Map(UNIVERSE.map((u) => [u.symbol, 0]));
  const shortBudget = shorts.length ? budget * 0.3 : 0;
  const longBudget = budget - shortBudget;

  // Volatility-scaled long allocation: weight ~ strength / dailyVol, capped.
  let remaining = longBudget;
  let pool = longs.slice(0, 10);
  for (let pass = 0; pass < 4 && remaining > 0.001 && pool.length; pass++) {
    const rawSum = pool.reduce((s, r) => s + Math.max(0.02, r.strength) / Math.max(r.f.dailyVol, 0.005), 0);
    const next = [];
    for (const r of pool) {
      const want = remaining * (Math.max(0.02, r.strength) / Math.max(r.f.dailyVol, 0.005)) / rawSum;
      const room = r.cap - weights.get(r.symbol);
      const add = Math.min(want, room);
      weights.set(r.symbol, weights.get(r.symbol) + add);
      if (room - add > 0.001) next.push(r);
    }
    remaining = longBudget - [...weights.values()].reduce((s, w) => s + Math.max(0, w), 0);
    pool = next;
  }
  if (shorts.length) {
    const each = shortBudget / shorts.length;
    for (const r of shorts) weights.set(r.symbol, -Math.min(each, r.cap * 0.7));
  }
  return { weights, regime: reg, grossBudget: budget };
}

/** Apply the daily guard: scale or flatten targets based on session P&L. */
export function guardScale(dayReturn, cfg = CONFIG) {
  if (dayReturn <= cfg.dayStopFrac) return { scale: 0, mode: 'stop' };
  if (dayReturn >= cfg.profitFlatFrac) return { scale: cfg.flatGross / cfg.grossTarget, mode: 'profit-flat' };
  if (dayReturn >= cfg.profitLockFrac) return { scale: cfg.lockGross / cfg.grossTarget, mode: 'profit-lock' };
  if (dayReturn <= cfg.daySoftFrac) return { scale: 0.5, mode: 'soft' };
  return { scale: 1, mode: 'normal' };
}

/**
 * Diff current positions against target weights into an order list.
 * positions: Map symbol -> {qty, price}; equity in USD.
 * Returns [{symbol, side, notional}] largest first, capped per tick.
 * Closing orders (toward zero) always sort before opening orders.
 */
export function planOrders(weights, positions, equity, priceMap, cfg = CONFIG) {
  const orders = [];
  for (const [symbol, target] of weights) {
    const price = priceMap.get(symbol);
    if (!price || !(equity > 0)) continue;
    const pos = positions.get(symbol);
    const current = pos ? (pos.qty * price) / equity : 0;
    const delta = target - current;
    if (Math.abs(delta) < cfg.minTradeFrac) continue;
    // Never flip through zero in one order: close first, reopen next tick.
    let trade = delta;
    if (current > 0 && target < 0) trade = -current;
    if (current < 0 && target > 0) trade = -current;
    const closing = Math.abs(current + trade) < Math.abs(current);
    orders.push({
      symbol,
      side: trade > 0 ? 'buy' : 'sell',
      notional: Math.abs(trade) * equity,
      closing,
      deltaFrac: Math.abs(trade),
    });
  }
  orders.sort((a, b) => (b.closing - a.closing) || (b.deltaFrac - a.deltaFrac));
  return orders.slice(0, cfg.maxOrdersPerTick);
}
