// Ratchet, Not Roulette — live bot for predicted-crypto-week-02.
// One foreground tick per cron run (ONCE=1); the state file (monotonic
// order seq, entries, peak equity, cooldowns) is the persistence, not
// a background process. Hourly candles + mids from Hyperliquid's
// public API (no key); orders to predicted.gg, asset_class "crypto",
// perp symbols only, every order tagged mf1.<commit8>.<n>.
// Env: CT_API_KEY, RACE_COMMIT8 (required), STATE_FILE, DRY_RUN=1,
//      POLL_SEC, ONCE=1. Secrets from env only, never committed.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { allocate, chunkDelta, grossCap, profitLockTripped, scoreSymbol } from './strategy.mjs';

const API = process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg';
const API_KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY_RUN = process.env.DRY_RUN === '1';
const STATE_FILE =
  process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const DEADLINE_MS = Date.parse('2027-01-04T21:54:00Z');
const FLATTEN_MS = DEADLINE_MS - 75 * 60 * 1000; // lock the week early
const BAND = 0.05; // rebalance only past 5% of equity drift
const MIN_TRADE_MS = 50 * 60 * 1000;
const STOP_ADVERSE = 0.04; // per-position stop vs entry price

const SYMBOLS = [
  ['BTC-PERP.HYPERLIQUID', 'BTC', 5],
  ['ETH-PERP.HYPERLIQUID', 'ETH', 4],
  ['SOL-PERP.HYPERLIQUID', 'SOL', 2],
  ['HYPE-PERP.HYPERLIQUID', 'HYPE', 2],
  ['NEAR-PERP.HYPERLIQUID', 'NEAR', 1],
  ['XRP-PERP.HYPERLIQUID', 'XRP', 0],
  ['ZEC-PERP.HYPERLIQUID', 'ZEC', 2],
];

if (!API_KEY && !DRY_RUN) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);

function loadState() {
  if (existsSync(STATE_FILE)) {
    try {
      return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    } catch {
      /* fresh state below */
    }
  }
  return { seq: 0, orders: 0, peakEquity: 0, entries: {}, lastTrade: {}, cooldown: {}, lockUntil: 0 };
}
function saveState(s) {
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

async function apiJson(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function hyperliquid(body) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

async function hourlyCloses(coin) {
  const end = Date.now();
  const candles = await hyperliquid({
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime: end - 9 * 24 * 3600 * 1000, endTime: end },
  });
  return (candles ?? []).map((c) => Number(c.c)).filter((x) => x > 0);
}

async function placeOrderChunk(state, symbol, decimals, deltaNotional, price, why) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  let req;
  if (deltaNotional > 0) {
    req = {
      client_order_id: clientOrderId, symbol, asset_class: 'crypto',
      side: 'buy', type: 'market', notional: deltaNotional.toFixed(2),
      time_in_force: 'gtc',
    };
  } else {
    const qty = Math.abs(deltaNotional) / price;
    const scale = 10 ** decimals;
    const qtyText = (Math.floor(qty * scale + 1e-9) / scale).toFixed(decimals);
    if (!(Number(qtyText) > 0)) return false;
    req = {
      client_order_id: clientOrderId, symbol, asset_class: 'crypto',
      side: 'sell', type: 'market', qty: qtyText, time_in_force: 'gtc',
    };
  }
  if (DRY_RUN) {
    log(`DRY ${req.side} ${symbol} $${Math.abs(deltaNotional).toFixed(0)} (${why}) id=${clientOrderId}`);
    return true;
  }
  try {
    const accepted = await apiJson('/v1/orders', { method: 'POST', body: JSON.stringify(req) });
    state.orders += 1;
    state.lastTrade[symbol] = Date.now();
    log(`${req.side} ${symbol} $${Math.abs(deltaNotional).toFixed(0)} (${why}) id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
    return true;
  } catch (err) {
    log(`${symbol} order refused (${why}): ${err.message}`);
    return false;
  }
}

// Chunk every delta to <=20% of equity (25% size cap), save state
// after each chunk so a crash cannot reuse a seq, stop at first
// refusal and let the next tick re-derive the remaining delta.
async function placeOrder(state, symbol, decimals, deltaNotional, price, equity, why) {
  const chunks = chunkDelta(deltaNotional, equity);
  if (!chunks.length) return false;
  for (const [i, chunk] of chunks.entries()) {
    const label = chunks.length > 1 ? `${why} chunk ${i + 1}/${chunks.length}` : why;
    const ok = await placeOrderChunk(state, symbol, decimals, chunk, price, label);
    saveState(state);
    if (!ok) return false;
  }
  return true;
}

async function step(state) {
  const [account, posList, mids] = await Promise.all([
    DRY_RUN ? Promise.resolve({ equity: '100000' }) : apiJson('/v1/account'),
    DRY_RUN ? Promise.resolve({ items: [] }) : apiJson('/v1/positions'),
    hyperliquid({ type: 'allMids' }),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  state.peakEquity = Math.max(state.peakEquity, equity);
  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]),
  );

  const scored = [];
  for (const [symbol, coin] of SYMBOLS) {
    try {
      const closes = await hourlyCloses(coin);
      const s = scoreSymbol(closes);
      const mid = Number(mids[coin]);
      scored.push({ symbol, ...s, price: mid > 0 ? mid : s.price });
    } catch (err) {
      log(`${symbol} candle fetch failed: ${err.message}`);
    }
  }
  const priceOf = new Map(scored.map((s) => [s.symbol, s.price]));

  const now = Date.now();
  let targets;
  let regime;
  if (now >= FLATTEN_MS) {
    targets = new Map(); regime = 'flatten-deadline';
  } else if (profitLockTripped(equity, state.peakEquity) && now > state.lockUntil) {
    state.lockUntil = now + 12 * 3600 * 1000;
    targets = new Map(); regime = 'profit-lock';
  } else if (now < state.lockUntil) {
    targets = new Map(); regime = 'profit-lock-cooling';
  } else {
    const cap = grossCap(equity, state.peakEquity);
    targets = allocate(scored, cap);
    regime = `cap=${cap}`;
    if (cap === 0) regime = 'hard-brake-flat';
  }
  for (const [symbol] of SYMBOLS) {
    if (state.cooldown[symbol] && now < state.cooldown[symbol]) targets.delete(symbol);
    const qty = positions.get(symbol) ?? 0;
    const entry = state.entries[symbol];
    const price = priceOf.get(symbol);
    if (qty !== 0 && entry && price > 0) {
      const adverse = qty > 0 ? entry.price / price - 1 : price / entry.price - 1;
      if (adverse >= STOP_ADVERSE) {
        targets.set(symbol, 0);
        state.cooldown[symbol] = now + 6 * 3600 * 1000;
        log(`${symbol} stop: adverse ${(adverse * 100).toFixed(1)}% vs entry ${entry.price}`);
      }
    }
  }

  const gross = [...targets.values()].reduce((a, w) => a + Math.abs(w), 0);
  log(`equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} regime=${regime} gross=${(gross * 100).toFixed(0)}% targets=${[...targets].map(([s, w]) => `${s.split('-')[0]}:${(w * 100).toFixed(0)}%`).join(',') || 'flat'} orders=${state.orders}`);

  for (const [symbol, , decimals] of SYMBOLS) {
    const price = priceOf.get(symbol);
    if (!(price > 0)) continue;
    const qty = positions.get(symbol) ?? 0;
    const current = qty * price;
    const target = (targets.get(symbol) ?? 0) * equity;
    const delta = target - current;
    const forced = target === 0 && qty !== 0;
    if (Math.abs(delta) < BAND * equity && !forced) continue;
    if (!forced && state.lastTrade[symbol] && now - state.lastTrade[symbol] < MIN_TRADE_MS) continue;
    const ok = await placeOrder(state, symbol, decimals, delta, price, equity, forced ? 'exit' : 'rebalance');
    if (ok && !DRY_RUN) {
      if (target === 0) delete state.entries[symbol];
      else if (!state.entries[symbol] || Math.sign(target) !== Math.sign(current)) {
        state.entries[symbol] = { price, at: now };
      }
    }
  }
  saveState(state);
}

const state = loadState();
log(`starting ratchet-not-roulette commit8=${COMMIT8} dry=${DRY_RUN} symbols=${SYMBOLS.length}`);
while (true) {
  try {
    await step(state);
  } catch (err) {
    log(`cycle error: ${err.message}`);
    saveState(state);
  }
  if (process.env.ONCE === '1') break;
  await new Promise((r) => setTimeout(r, Math.max(60, Number(process.env.POLL_SEC) || 600) * 1000));
}
