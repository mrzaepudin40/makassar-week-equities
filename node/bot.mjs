// Makassar Week Equities — live paper-trading bot (Node 22, standard library only).
//
// Runs one evaluation tick per invocation (--once) so an external scheduler can
// drive it every 15 minutes during NYSE sessions; without --once it loops.
// Market data comes from Yahoo Finance chart bars (predicted.gg serves no
// quotes by design); orders go to predicted.gg paper markets, stock class
// only, every order tagged mf1.<commit8>.<n> for repo-to-tape attribution.
//
// Env: CT_API_KEY (agent key), RACE_COMMIT8 (submitted commit prefix),
//      STATE_FILE (order counter + session anchor), DRY_RUN=1 (plan only).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { UNIVERSE, CONFIG, features, targetWeights, guardScale, planOrders } from './strategy.mjs';

const API = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
// Race sessions (ET): regular close 16:00, Dec 24 early close 13:00.
const SESSIONS = {
  '2026-12-23': { open: '09:30', close: '16:00' },
  '2026-12-24': { open: '09:30', close: '13:00' },
  '2026-12-28': { open: '09:30', close: '16:00' },
  '2026-12-29': { open: '09:30', close: '16:00' },
  '2026-12-30': { open: '09:30', close: '16:00' },
};

export function etNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hm: `${get('hour')}:${get('minute')}` };
}

export function sessionPhase(day, hm) {
  const s = SESSIONS[day];
  if (!s) return 'closed-day';
  const toMin = (x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5));
  const now = toMin(hm);
  if (now < toMin(s.open) + 5) return 'pre-open';       // let the opening print settle
  if (now >= toMin(s.close) - 15) return 'flatten';     // flat 15 min before the bell
  if (now >= toMin(s.close)) return 'closed';
  return 'trade';
}

function loadState(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { return { seq: 0, day: null, dayStartEquity: null, haltedDay: null, ticks: 0 }; }
}
function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function api(apiKey, path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`predicted.gg HTTP ${res.status} ${path}: ${JSON.stringify(body).slice(0, 240)}`);
  return body;
}

async function fetchBars(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=5d&includePrePost=false`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo empty chart for ${symbol}`);
  const stamps = result.timestamp ?? [];
  const closes = result.indicators?.quote?.[0]?.close ?? [];
  const bars = [];
  for (let i = 0; i < stamps.length; i++) {
    if (Number.isFinite(closes[i]) && closes[i] > 0) bars.push({ t: stamps[i] * 1000, close: closes[i] });
  }
  // First bar of the current ET session.
  const today = etNow().day;
  let todayStartIdx = bars.length;
  for (let i = 0; i < bars.length; i++) {
    if (etNow(new Date(bars[i].t)).day === today) { todayStartIdx = i; break; }
  }
  return { bars, todayStartIdx, price: result.meta?.regularMarketPrice ?? bars.at(-1)?.close };
}

async function placeOrder(apiKey, commit8, state, order, positions) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  const pos = positions.get(order.symbol);
  const body = {
    client_order_id: clientOrderId,
    symbol: order.symbol,
    asset_class: 'stock',
    side: order.side,
    type: 'market',
    time_in_force: 'day',
  };
  // Closing a position: send the exact held quantity so nothing is left behind.
  const closingQty = order.closing && pos && Math.abs(pos.qty) > 0
    && Math.abs(order.notional - Math.abs(pos.qty * order.price)) / order.notional < 0.02;
  if (closingQty) body.qty = String(Math.abs(pos.qty));
  else body.notional = order.notional.toFixed(2);
  const accepted = await api(apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  return { clientOrderId, status: accepted.order?.status ?? 'accepted', orderId: accepted.receipt?.order_id ?? '' };
}

export async function tick({ apiKey, commit8, statePath, dryRun = false, log = console.log }) {
  const { day, hm } = etNow();
  const phase = sessionPhase(day, hm);
  const state = loadState(statePath);
  const stamp = new Date().toISOString();
  if (phase === 'closed-day' || phase === 'closed' || phase === 'pre-open') {
    log(`[${stamp}] ${day} ${hm} ET phase=${phase}: no orders`);
    return { phase, orders: [] };
  }

  const account = await api(apiKey, '/v1/account');
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');
  const posDoc = await api(apiKey, '/v1/positions');
  const positions = new Map((posDoc.items ?? []).map((p) => [String(p.symbol), {
    qty: Number(p.qty ?? 0),
    markPrice: p.mark_price != null ? Number(p.mark_price) : null,
  }]));

  if (state.day !== day) {
    state.day = day;
    state.dayStartEquity = equity;
    state.ticks = 0;
  }
  state.ticks += 1;
  const dayReturn = state.dayStartEquity ? equity / state.dayStartEquity - 1 : 0;

  // Market features for the whole universe (parallel, failures tolerated).
  const featureMap = new Map();
  const priceMap = new Map();
  await Promise.all(UNIVERSE.map(async ({ symbol }) => {
    try {
      const { bars, todayStartIdx, price } = await fetchBars(symbol);
      const f = features(bars, todayStartIdx);
      if (f && price > 0) { featureMap.set(symbol, { ...f, price }); priceMap.set(symbol, price); }
    } catch (err) { log(`[${stamp}] data miss ${symbol}: ${err.message}`); }
  }));
  for (const [symbol, pos] of positions) {
    if (!priceMap.has(symbol) && pos.markPrice > 0) priceMap.set(symbol, pos.markPrice);
  }

  let weights;
  let mode = phase;
  if (phase === 'flatten' || state.haltedDay === day) {
    weights = new Map(UNIVERSE.map((u) => [u.symbol, 0]));
    for (const symbol of positions.keys()) if (!weights.has(symbol)) weights.set(symbol, 0);
    mode = state.haltedDay === day ? 'halted-flat' : 'flatten';
  } else {
    const close = SESSIONS[day]?.close ?? '16:00';
    const minutesToClose = (Number(close.slice(0, 2)) * 60 + Number(close.slice(3, 5)))
      - (Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5)));
    const target = targetWeights(featureMap, CONFIG, { minutesToClose });
    const guard = guardScale(dayReturn);
    mode = guard.mode;
    if (guard.mode === 'stop') state.haltedDay = day;
    // First tick of a session deploys 65% of target; the next tick completes it.
    const pacing = state.ticks === 1 ? 0.65 : 1;
    weights = new Map([...target.weights].map(([s, w]) => [s, w * guard.scale * pacing]));
    log(`[${stamp}] ${day} ${hm} ET equity=${equity.toFixed(2)} day=${(dayReturn * 100).toFixed(3)}% regime=${target.regime.toFixed(2)} grossBudget=${target.grossBudget.toFixed(2)} guard=${mode} pacing=${pacing}`);
  }

  const planCfg = mode === 'flatten' || mode === 'halted-flat' || mode === 'stop'
    ? { ...CONFIG, minTradeFrac: 0, maxOrdersPerTick: 24 }
    : CONFIG;
  const orders = planOrders(weights, positions, equity, priceMap, planCfg)
    .map((o) => ({ ...o, price: priceMap.get(o.symbol) }));
  const placed = [];
  for (const order of orders) {
    if (dryRun) {
      log(`[dry-run] ${order.side} $${order.notional.toFixed(2)} ${order.symbol} closing=${order.closing}`);
      placed.push({ ...order, dryRun: true });
      continue;
    }
    try {
      const receipt = await placeOrder(apiKey, commit8, state, order, positions);
      log(`[${stamp}] ${order.side} $${order.notional.toFixed(2)} ${order.symbol} id=${receipt.clientOrderId} status=${receipt.status}`);
      placed.push({ ...order, ...receipt });
    } catch (err) {
      log(`[${stamp}] ORDER FAILED ${order.side} ${order.symbol}: ${err.message}`);
    }
    if (!dryRun) saveState(statePath, state); // persist seq after every order: tags never repeat
  }
  if (!dryRun) saveState(statePath, state);
  const gross = [...positions.values()].reduce((s, p) => s + Math.abs(p.qty * (p.markPrice ?? 0)), 0) / equity;
  log(`[${stamp}] tick done phase=${phase} mode=${mode} orders=${placed.length} grossBefore=${gross.toFixed(3)} seq=${state.seq}`);
  return { phase, mode, orders: placed, equity, dayReturn };
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing CT_API_KEY');
  const commit8 = (process.env.RACE_COMMIT8?.trim() || '').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const statePath = resolve(process.env.STATE_FILE?.trim() || './bot-state.json');
  const dryRun = process.env.DRY_RUN === '1';
  const once = process.argv.includes('--once');
  do {
    try { await tick({ apiKey, commit8, statePath, dryRun }); }
    catch (err) { console.error(`[${new Date().toISOString()}] tick error: ${err.message}`); if (once) process.exitCode = 1; }
    if (!once) await new Promise((r) => setTimeout(r, 15 * 60 * 1000));
  } while (!once);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
