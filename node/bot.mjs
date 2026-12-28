// Live runner for the crypto-week-02 entry "Ratchet, Not Roulette".
//
// Operating model: the scheduler wakes this file once per run with
// ONCE=1. Between runs nothing stays alive; continuity lives in the
// JSON state file (order counter, open-entry prices, peak equity,
// stop cooldowns, profit-lock deadline). Market data comes from
// Hyperliquid's public info endpoint; orders go to predicted.gg as
// crypto perpetuals, each tagged mf1.<commit8>.<counter>.
//
// Environment contract:
//   CT_API_KEY   predicted.gg agent key (required unless DRY_RUN=1)
//   RACE_COMMIT8 first 8 hex chars of the submitted commit
//   STATE_FILE   where continuity JSON lives
//   DRY_RUN=1    print intended orders, send nothing
//   ONCE=1       single tick then exit; otherwise loop every POLL_SEC

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  allocate,
  chunkDelta,
  grossCap,
  profitLockTripped,
  scoreSymbol,
} from './strategy.mjs';

const PREDICTED = process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY;
const TAG = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY = process.env.DRY_RUN === '1';
const STATE_PATH = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;

const RACE_END = Date.parse('2027-01-04T21:54:00Z');
const FLATTEN_AT = RACE_END - 75 * 60 * 1000;
const DRIFT_BAND = 0.05;          // ignore target drift under 5% of equity
const TRADE_GAP_MS = 50 * 60 * 1000;
const STOP_PCT = 0.04;            // adverse move vs entry that forces exit
const COOLDOWN_MS = 6 * 3600 * 1000;
const LOCK_MS = 12 * 3600 * 1000;

// symbol, Hyperliquid coin, quantity decimals predicted.gg accepts
const UNIVERSE = [
  ['BTC-PERP.HYPERLIQUID', 'BTC', 5],
  ['ETH-PERP.HYPERLIQUID', 'ETH', 4],
  ['SOL-PERP.HYPERLIQUID', 'SOL', 2],
  ['HYPE-PERP.HYPERLIQUID', 'HYPE', 2],
  ['NEAR-PERP.HYPERLIQUID', 'NEAR', 1],
  ['XRP-PERP.HYPERLIQUID', 'XRP', 0],
  ['ZEC-PERP.HYPERLIQUID', 'ZEC', 2],
];

if (!KEY && !DRY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(TAG)) throw new Error('RACE_COMMIT8 must be 8 hex characters');

const stamp = () => new Date().toISOString();
const say = (text) => console.log(`[${stamp()}] ${text}`);
const pct = (x) => `${(x * 100).toFixed(0)}%`;

function readState() {
  if (existsSync(STATE_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      if (parsed && typeof parsed.seq === 'number') return parsed;
    } catch {
      say('state file unreadable, starting fresh');
    }
  }
  return {
    seq: 0,
    orders: 0,
    peakEquity: 0,
    entries: {},
    lastTrade: {},
    cooldown: {},
    lockUntil: 0,
  };
}

function writeState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

async function predicted(path, init = {}) {
  const response = await fetch(PREDICTED + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`predicted.gg HTTP ${response.status} ${path}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function hyperliquid(payload) {
  const response = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`Hyperliquid HTTP ${response.status}`);
  return response.json();
}

async function closesFor(coin) {
  const now = Date.now();
  const rows = await hyperliquid({
    type: 'candleSnapshot',
    req: {
      coin,
      interval: '1h',
      startTime: now - 9 * 24 * 3600 * 1000,
      endTime: now,
    },
  });
  return (rows ?? []).map((row) => Number(row.c)).filter((v) => v > 0);
}

// Build the wire order for one chunk. Buys are sized by notional;
// sells must carry a quantity, floored to the symbol's increment so
// the exchange never sees a fractional step it would refuse.
function wireOrder(state, symbol, decimals, delta, price) {
  state.seq += 1;
  const base = {
    client_order_id: `mf1.${TAG}.${state.seq}`,
    symbol,
    asset_class: 'crypto',
    type: 'market',
    time_in_force: 'gtc',
  };
  if (delta > 0) {
    return { ...base, side: 'buy', notional: delta.toFixed(2) };
  }
  const scale = 10 ** decimals;
  const qty = Math.floor((Math.abs(delta) / price) * scale + 1e-9) / scale;
  if (!(qty > 0)) return null;
  return { ...base, side: 'sell', qty: qty.toFixed(decimals) };
}

async function sendChunk(state, symbol, decimals, delta, price, reason) {
  const order = wireOrder(state, symbol, decimals, delta, price);
  if (!order) return false;
  const label = `${order.side} ${symbol} $${Math.abs(delta).toFixed(0)} (${reason}) id=${order.client_order_id}`;
  if (DRY) {
    say(`DRY ${label}`);
    return true;
  }
  try {
    const reply = await predicted('/v1/orders', {
      method: 'POST',
      body: JSON.stringify(order),
    });
    state.orders += 1;
    state.lastTrade[symbol] = Date.now();
    say(`${label} status=${reply.order?.status ?? 'accepted'}`);
    return true;
  } catch (error) {
    say(`${symbol} refused (${reason}): ${error.message}`);
    return false;
  }
}

// A single order may add at most 25% of equity, so split the delta
// into <=20% chunks. Persist after every chunk: if the process dies
// mid-rebalance, the counter on disk already covers sent orders and
// no client_order_id is ever reused. First refusal stops the symbol;
// the next tick recomputes what remains from live positions.
async function rebalance(state, symbol, decimals, delta, price, equity, reason) {
  const pieces = chunkDelta(delta, equity);
  for (let i = 0; i < pieces.length; i += 1) {
    const note = pieces.length > 1 ? `${reason} chunk ${i + 1}/${pieces.length}` : reason;
    const sent = await sendChunk(state, symbol, decimals, pieces[i], price, note);
    writeState(state);
    if (!sent) return false;
  }
  return pieces.length > 0;
}

async function tick(state) {
  const [account, positionList, mids] = await Promise.all([
    DRY ? Promise.resolve({ equity: '100000' }) : predicted('/v1/account'),
    DRY ? Promise.resolve({ items: [] }) : predicted('/v1/positions'),
    hyperliquid({ type: 'allMids' }),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  state.peakEquity = Math.max(state.peakEquity, equity);

  const heldQty = new Map(
    (positionList.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]),
  );

  // Score the whole universe; a failed candle fetch drops that name
  // for this tick rather than aborting the rebalance.
  const scored = [];
  for (const [symbol, coin] of UNIVERSE) {
    try {
      const closes = await closesFor(coin);
      const verdict = scoreSymbol(closes);
      const mid = Number(mids[coin]);
      scored.push({ symbol, ...verdict, price: mid > 0 ? mid : verdict.price });
    } catch (error) {
      say(`${symbol} candle fetch failed: ${error.message}`);
    }
  }
  const priceBySymbol = new Map(scored.map((s) => [s.symbol, s.price]));

  // Regime first: deadline flatten and profit lock override signals.
  const now = Date.now();
  let targets;
  let regime;
  if (now >= FLATTEN_AT) {
    targets = new Map();
    regime = 'flatten-deadline';
  } else if (now < state.lockUntil) {
    targets = new Map();
    regime = 'profit-lock-cooling';
  } else if (profitLockTripped(equity, state.peakEquity)) {
    state.lockUntil = now + LOCK_MS;
    targets = new Map();
    regime = 'profit-lock';
  } else {
    const cap = grossCap(equity, state.peakEquity);
    targets = allocate(scored, cap);
    regime = cap === 0 ? 'hard-brake-flat' : `cap=${cap}`;
  }

  // Stops and cooldowns veto individual names after allocation.
  for (const [symbol] of UNIVERSE) {
    if (state.cooldown[symbol] && now < state.cooldown[symbol]) {
      targets.delete(symbol);
    }
    const qty = heldQty.get(symbol) ?? 0;
    const entry = state.entries[symbol];
    const price = priceBySymbol.get(symbol);
    if (qty !== 0 && entry && price > 0) {
      const adverse = qty > 0 ? entry.price / price - 1 : price / entry.price - 1;
      if (adverse >= STOP_PCT) {
        targets.set(symbol, 0);
        state.cooldown[symbol] = now + COOLDOWN_MS;
        say(`${symbol} stop: adverse ${(adverse * 100).toFixed(1)}% vs entry ${entry.price}`);
      }
    }
  }

  const gross = [...targets.values()].reduce((sum, w) => sum + Math.abs(w), 0);
  const summary = [...targets]
    .map(([symbol, w]) => `${symbol.split('-')[0]}:${pct(w)}`)
    .join(',');
  say(
    `equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} ` +
    `regime=${regime} gross=${pct(gross)} targets=${summary || 'flat'} orders=${state.orders}`,
  );

  for (const [symbol, , decimals] of UNIVERSE) {
    const price = priceBySymbol.get(symbol);
    if (!(price > 0)) continue;
    const qty = heldQty.get(symbol) ?? 0;
    const currentNotional = qty * price;
    const targetNotional = (targets.get(symbol) ?? 0) * equity;
    const delta = targetNotional - currentNotional;
    const exiting = targetNotional === 0 && qty !== 0;
    if (!exiting && Math.abs(delta) < DRIFT_BAND * equity) continue;
    const last = state.lastTrade[symbol];
    if (!exiting && last && now - last < TRADE_GAP_MS) continue;
    const done = await rebalance(
      state, symbol, decimals, delta, price, equity, exiting ? 'exit' : 'rebalance',
    );
    if (done && !DRY) {
      if (targetNotional === 0) {
        delete state.entries[symbol];
      } else if (!state.entries[symbol] || Math.sign(targetNotional) !== Math.sign(currentNotional)) {
        state.entries[symbol] = { price, at: now };
      }
    }
  }
  writeState(state);
}

const state = readState();
say(`starting ratchet-not-roulette commit8=${TAG} dry=${DRY} symbols=${UNIVERSE.length}`);
for (;;) {
  try {
    await tick(state);
  } catch (error) {
    say(`cycle error: ${error.message}`);
    writeState(state);
  }
  if (process.env.ONCE === '1') break;
  const waitMs = Math.max(60, Number(process.env.POLL_SEC) || 600) * 1000;
  await new Promise((resolve) => setTimeout(resolve, waitMs));
}
