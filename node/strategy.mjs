// Ratchet, Not Roulette — pure strategy math (no I/O, unit-tested).
//
// Synthesis of three team cards + our race history:
// - Top-10 crypto races returned 6.6-22.6% from volatile-coin
//   concentration + ratchet + profit-lock; thin diversified sizing
//   returned +0.14%/+0.38% and ranked 384/899 and 189/937.
// - Our perps-week01 is ~-3.5%: gross 170% in the wrong direction is
//   the killer, and favorite-carry (predictions) failed outright.
// - MPPM(gamma=10) punishes variance/DD hard; paid zone here is wide
//   (50 places), so a clean shallow path beats a spiky one.
// Therefore: concentrate in the top-3 signed-momentum perps ONLY when
// horizons agree, start gross at 80% of equity (not 170%), ratchet up
// only on banked gains, brake hard on drawdown, lock profits early.

export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}

const ret = (closes, bars) =>
  closes.length > bars ? closes.at(-1) / closes.at(-1 - bars) - 1 : 0;

// Score one perp from hourly closes. Direction must be confirmed:
// 6h, 24h and EMA trend must agree in sign, otherwise the name is
// disqualified (score 0) — no carrying a favorite through a flip.
export function scoreSymbol(closes) {
  const clean = (closes ?? []).filter((x) => typeof x === 'number' && x > 0);
  if (clean.length < 80) return { score: 0, price: clean.at(-1) ?? 0 };
  const price = clean.at(-1);
  const fast = ema(clean.slice(-72), 12);
  const slow = ema(clean.slice(-168), 48);
  const trend = (fast - slow) / slow;
  const r6h = ret(clean, 6);
  const r24h = ret(clean, 24);
  const r72h = ret(clean, 72);
  const agree =
    Math.sign(r6h) === Math.sign(r24h) &&
    Math.sign(trend) === Math.sign(r24h) &&
    r24h !== 0;
  if (!agree) return { score: 0, price, trend, r6h, r24h, r72h };
  const rets = [];
  for (let i = clean.length - 48; i < clean.length; i++) {
    rets.push(Math.log(clean[i] / clean[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const dailyVol = sd * Math.sqrt(24);
  const raw = 2.0 * trend + 1.2 * r6h + 1.0 * r24h + 0.5 * r72h;
  // Mild vol penalty: wild-but-trending still ranks, chaos does not.
  const score = raw - Math.sign(raw) * 0.3 * Math.max(0, dailyVol - 0.06);
  return { score, price, trend, r6h, r24h, r72h, dailyVol };
}

// Gross notional cap (fraction of equity): 80% to start, ratchet up
// only on banked gains, cut fast when behind, flat on deep DD so a
// -3.5% wrong-direction hole cannot repeat.
export function grossCap(equity, peakEquity) {
  const gain = equity / 100000 - 1;
  const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
  if (dd >= 0.035 || gain <= -0.035) return 0; // hard brake: flat
  if (gain >= 0.06) return 1.3;
  if (gain >= 0.03) return 1.1;
  if (gain >= 0.015) return 0.95;
  if (gain <= -0.02) return 0.35;
  if (gain <= -0.01) return 0.55;
  return 0.8;
}

// Top-3 confirmed names, per-name cap 40% of equity, weights by score
// strength. Weak field = mostly cash; cash beats a coin flip after
// funding/fees/variance under gamma=10.
export function allocate(scored, cap) {
  const ranked = scored
    .filter((s) => Number.isFinite(s.score) && s.price > 0 && Math.abs(s.score) > 0.008)
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
  const picks = ranked.slice(0, 3);
  if (!picks.length || cap <= 0) return new Map();
  const strength = clamp(Math.abs(picks[0].score) / 0.05, 0.35, 1);
  const gross = cap * strength;
  const total = picks.reduce((a, s) => a + Math.abs(s.score), 0);
  const out = new Map();
  for (const s of picks) {
    const w = Math.min(0.4, (gross * Math.abs(s.score)) / total);
    out.set(s.symbol, Math.sign(s.score) * w);
  }
  return out;
}

// predicted.gg caps one order at 25% of equity; chunk deltas into
// orders of at most 20% of equity, evenly, no tiny remainder.
export const MAX_ORDER_FRACTION = 0.2;
export function chunkDelta(deltaNotional, equity, maxFraction = MAX_ORDER_FRACTION) {
  if (!Number.isFinite(deltaNotional) || deltaNotional === 0) return [];
  if (!(equity > 0) || !(maxFraction > 0)) return [];
  const cap = equity * maxFraction;
  const n = Math.ceil(Math.abs(deltaNotional) / cap);
  return Array.from({ length: n }, () => deltaNotional / n);
}

// Profit lock: bank a good week instead of donating it back.
export function profitLockTripped(equity, peakEquity) {
  const gain = equity / 100000 - 1;
  const giveBack = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
  if (gain >= 0.06 && giveBack >= 0.015) return true;
  if (gain >= 0.03 && giveBack >= 0.02) return true;
  return false;
}
