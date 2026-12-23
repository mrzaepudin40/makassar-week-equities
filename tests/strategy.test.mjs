import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UNIVERSE, CONFIG, mppm, features, targetWeights, guardScale, planOrders } from '../node/strategy.mjs';
import { bindNonce, base32Lower } from '../node/bind.mjs';
import { sessionPhase } from '../node/bot.mjs';

function bars(start, driftPerBar, n = 390, wiggle = 0.0004) {
  const out = [];
  let price = start;
  for (let i = 0; i < n; i++) {
    price *= 1 + driftPerBar + wiggle * Math.sin(i / 7);
    out.push({ t: i * 300000, close: price });
  }
  return out;
}

function featureMap(driftBySymbol) {
  const map = new Map();
  for (const u of UNIVERSE) {
    const drift = driftBySymbol[u.symbol] ?? driftBySymbol.default ?? 0.00005;
    const b = bars(100, drift);
    map.set(u.symbol, features(b, b.length - 78));
  }
  return map;
}

test('mppm rewards steady gains and punishes variance at gamma=10', () => {
  const steady = mppm([0.002, 0.002, 0.002, 0.002, 0.002]);
  const swingy = mppm([0.02, -0.016, 0.02, -0.016, 0.002]);
  const cash = mppm([0, 0, 0, 0, 0]);
  assert.ok(steady > 0.4, `steady ${steady}`);
  assert.ok(swingy < steady, `swingy ${swingy} vs steady ${steady}`);
  assert.ok(cash < 0, 'cash trails the risk-free rate');
});

test('features detect an uptrend and a downtrend', () => {
  const up = bars(100, 0.0004);
  const down = bars(100, -0.0004);
  assert.ok(features(up, up.length - 78).score > 0);
  assert.ok(features(down, down.length - 78).score < 0);
});

test('target weights respect caps and the gross budget in a rally', () => {
  const { weights, grossBudget } = targetWeights(featureMap({ default: 0.0003 }));
  let gross = 0;
  for (const u of UNIVERSE) {
    const w = weights.get(u.symbol);
    assert.ok(Math.abs(w) <= u.cap + 1e-9, `${u.symbol} ${w} over cap`);
    gross += Math.abs(w);
  }
  assert.ok(gross <= grossBudget + 1e-9, `gross ${gross} over budget ${grossBudget}`);
  assert.ok(gross > 0.4, 'a broad rally should deploy real exposure');
});

test('risk-off tape cuts gross and can short laggards', () => {
  const map = featureMap({ default: -0.00035, GLD: 0.0002, TLT: 0.00015 });
  const { weights, regime: reg } = targetWeights(map);
  assert.ok(reg < 0, `regime ${reg}`);
  const gross = [...weights.values()].reduce((s, w) => s + Math.abs(w), 0);
  assert.ok(gross <= CONFIG.grossTarget, `gross ${gross} should shrink risk-off`);
});

test('guard stops, softens, and locks profit at the documented levels', () => {
  assert.equal(guardScale(-0.004).mode, 'stop');
  assert.equal(guardScale(-0.0025).mode, 'soft');
  assert.equal(guardScale(0.001).mode, 'normal');
  assert.equal(guardScale(0.005).mode, 'profit-lock');
  assert.equal(guardScale(0.008).mode, 'profit-flat');
  assert.equal(guardScale(-0.004).scale, 0);
});

test('planOrders diffs positions, closes first, and skips dust', () => {
  const weights = new Map([['SPY', 0.15], ['QQQ', 0], ['AAPL', 0.10]]);
  const positions = new Map([
    ['SPY', { qty: 100, markPrice: 100 }],
    ['QQQ', { qty: 50, markPrice: 100 }],
    ['AAPL', { qty: 99, markPrice: 100 }],
  ]);
  const prices = new Map([['SPY', 100], ['QQQ', 100], ['AAPL', 100]]);
  const orders = planOrders(weights, positions, 100000, prices);
  assert.equal(orders[0].symbol, 'QQQ', 'closing order first');
  assert.equal(orders[0].side, 'sell');
  assert.ok(orders.some((o) => o.symbol === 'SPY' && o.side === 'buy'));
  assert.ok(!orders.some((o) => o.symbol === 'AAPL'), 'dust rebalance skipped');
});

test('bind nonce is deterministic and well-formed', () => {
  const nonce = bindNonce('predicted-stocks-week-01', 'acct-1', 'agt_x');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, bindNonce('predicted-stocks-week-01', 'acct-1', 'agt_x'));
  assert.notEqual(nonce, bindNonce('predicted-stocks-week-01', 'acct-2', 'agt_x'));
  assert.equal(base32Lower(Buffer.from([0xff, 0xff])), '777q');
});

test('volatility targeting and time decay shrink the gross budget', () => {
  const calm = featureMap({ default: 0.0003 });
  const base = targetWeights(calm, CONFIG, { minutesToClose: 300 }).grossBudget;
  const late = targetWeights(calm, CONFIG, { minutesToClose: 20 }).grossBudget;
  assert.ok(late < base * 0.6, `late ${late} vs base ${base}`);
  const jumpy = featureMap({ default: 0.0003 });
  for (const f of jumpy.values()) f.dailyVol = 0.02;
  const jumpyBudget = targetWeights(jumpy, CONFIG, { minutesToClose: 300 }).grossBudget;
  assert.ok(jumpyBudget < base, `jumpy ${jumpyBudget} vs base ${base}`);
});

test('simulator is deterministic and produces finite scores', async () => {
  const { simulateWeek } = await import('../node/simulate.mjs');
  const a = simulateWeek(42, { name: 'rally', drift: 0.004, vol: 0.007 });
  const b = simulateWeek(42, { name: 'rally', drift: 0.004, vol: 0.007 });
  assert.deepEqual(a.dailyReturns, b.dailyReturns);
  assert.ok(Number.isFinite(a.score));
  assert.equal(a.dailyReturns.length, 5);
});

test('session calendar handles the early close and flat window', () => {
  assert.equal(sessionPhase('2026-12-23', '10:00'), 'trade');
  assert.equal(sessionPhase('2026-12-23', '15:50'), 'flatten');
  assert.equal(sessionPhase('2026-12-24', '12:50'), 'flatten');
  assert.equal(sessionPhase('2026-12-24', '11:00'), 'trade');
  assert.equal(sessionPhase('2026-12-25', '11:00'), 'closed-day');
  assert.equal(sessionPhase('2026-12-30', '09:31'), 'pre-open');
});
