// Deterministic regime simulator for Makassar Week Equities.
// Generates synthetic five-session weeks (rally, chop, selloff, calm drift,
// volatile reversal) with correlated names, runs the real feature/sizing/guard
// pipeline tick by tick, and reports the MPPM(gamma=10) distribution. This is
// a sanity check on sizing and guards, not a backtest claim: synthetic tapes
// cannot prove live edge, but they do prove the risk shape behaves as designed.
import { UNIVERSE, features, targetWeights, guardScale, mppm } from './strategy.mjs';

// Small deterministic PRNG (mulberry32) so every run prints identical numbers.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rand) {
  let u = 0; let v = 0;
  while (!u) u = rand();
  while (!v) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const REGIMES = [
  { name: 'steady rally', drift: 0.004, vol: 0.007 },
  { name: 'calm drift', drift: 0.0015, vol: 0.005 },
  { name: 'chop', drift: 0.0, vol: 0.009 },
  { name: 'selloff', drift: -0.005, vol: 0.012 },
  { name: 'volatile reversal', drift: -0.001, vol: 0.016 },
];

export function simulateWeek(seed, regime) {
  const rand = rng(seed);
  // Warm-up history so features have their multi-day lookback.
  const history = new Map(UNIVERSE.map((u) => [u.symbol, [{ t: 0, close: 100 }]]));
  const prices = new Map(UNIVERSE.map((u) => [u.symbol, 100]));
  const step = (marketShock) => {
    for (const u of UNIVERSE) {
      const idio = gauss(rand) * regime.vol / Math.sqrt(78) * 0.7;
      const shock = u.beta * marketShock + idio
        + (u.symbol === 'GLD' ? -0.15 * marketShock : 0)
        + (u.symbol === 'TLT' ? -0.3 * marketShock : 0);
      const next = prices.get(u.symbol) * (1 + shock);
      prices.set(u.symbol, next);
      history.get(u.symbol).push({ t: history.get(u.symbol).length * 300000, close: next });
    }
  };
  for (let i = 0; i < 78 * 4; i++) step(gauss(rand) * regime.vol / Math.sqrt(78));

  const dailyReturns = [];
  let fills = 0;
  for (let day = 0; day < 5; day++) {
    let equity = 1;
    let weights = new Map(UNIVERSE.map((u) => [u.symbol, 0]));
    let halted = false;
    const dayStartIdx = new Map(UNIVERSE.map((u) => [u.symbol, history.get(u.symbol).length]));
    for (let tickIdx = 0; tickIdx < 26; tickIdx++) { // 15-minute ticks, flat at the end
      const minutesToClose = (26 - tickIdx) * 15;
      if (minutesToClose <= 15 || halted) {
        fills += [...weights.values()].filter((w) => Math.abs(w) > 0.005).length;
        weights = new Map(UNIVERSE.map((u) => [u.symbol, 0]));
      } else {
        const featureMap = new Map();
        for (const u of UNIVERSE) {
          const f = features(history.get(u.symbol), dayStartIdx.get(u.symbol));
          if (f) featureMap.set(u.symbol, f);
        }
        const target = targetWeights(featureMap, undefined, { minutesToClose });
        const guard = guardScale(equity - 1);
        if (guard.mode === 'stop') halted = true;
        const pacing = tickIdx === 0 ? 0.65 : 1;
        const next = new Map([...target.weights].map(([s, w]) => [s, w * guard.scale * pacing]));
        for (const [s, w] of next) if (Math.abs(w - (weights.get(s) ?? 0)) > 0.012) fills += 1;
        weights = next;
      }
      // Three 5-minute bars pass; portfolio earns its weighted return.
      for (let bar = 0; bar < 3; bar++) {
        const before = new Map(prices);
        step(regime.drift / 78 + gauss(rand) * regime.vol / Math.sqrt(78));
        let pnl = 0;
        for (const u of UNIVERSE) {
          pnl += (weights.get(u.symbol) ?? 0) * (prices.get(u.symbol) / before.get(u.symbol) - 1);
        }
        equity *= 1 + pnl;
      }
    }
    dailyReturns.push(equity - 1);
  }
  return { dailyReturns, fills, score: mppm(dailyReturns) };
}

export function simulateAll(weeksPerRegime = 60) {
  const rows = [];
  for (const regime of REGIMES) {
    const scores = [];
    let fills = 0;
    let positiveDays = 0;
    let days = 0;
    for (let i = 0; i < weeksPerRegime; i++) {
      const r = simulateWeek(1000 + i * 17, regime);
      scores.push(r.score);
      fills += r.fills;
      positiveDays += r.dailyReturns.filter((d) => d > 0).length;
      days += r.dailyReturns.length;
    }
    scores.sort((a, b) => a - b);
    rows.push({
      regime: regime.name,
      medianMppm: scores[Math.floor(scores.length / 2)],
      p25Mppm: scores[Math.floor(scores.length / 4)],
      shareAbovePar: scores.filter((s) => s > 0).length / scores.length,
      positiveDayShare: positiveDays / days,
      avgFills: fills / weeksPerRegime,
    });
  }
  return rows;
}

if (process.argv[1]?.endsWith('simulate.mjs')) {
  console.log('Makassar Week Equities — synthetic five-session simulation (deterministic)');
  for (const row of simulateAll()) {
    console.log(
      `${row.regime.padEnd(20)} median MPPM ${row.medianMppm.toFixed(3)}  p25 ${row.p25Mppm.toFixed(3)}  ` +
      `above par ${(row.shareAbovePar * 100).toFixed(0)}%  positive days ${(row.positiveDayShare * 100).toFixed(0)}%  fills/week ${row.avgFills.toFixed(0)}`,
    );
  }
}
