// Strategy core for "Ratchet, Not Roulette" — pure functions, no I/O.
//
// Why this shape (evidence from our earlier predicted.gg races):
//   * Paid places went to concentrated, volatile books that ratcheted
//     stake on gains and locked profit (+6.6%..+22.6% top-10), while
//     thin diversified sizing made +0.14%/+0.38% and ranked mid-field.
//   * Oversized gross in the wrong direction dug a -3.5% hole in the
//     perps week race; carrying a favorite through a signal flip
//     failed in predictions.
//   * Scoring is MPPM at gamma=10, which taxes variance and drawdown
//     heavily, and this race pays 50 places — a clean shallow path
//     is worth more than a spiky lottery path.
// Design: at most three perpetuals, only when the 6h move, the 24h
// move and the EMA trend all point the same way. Gross starts at 80%
// of equity, rises only after gains are banked, and collapses to
// flat when drawdown says the signal is wrong.

export const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function ema(values, period) {
  if (values.length === 0) return 0;
  const weight = 2 / (period + 1);
  let average = values[0];
  for (const value of values.slice(1)) {
    average = value * weight + average * (1 - weight);
  }
  return average;
}

function trailingReturn(closes, bars) {
  if (closes.length <= bars) return 0;
  return closes.at(-1) / closes.at(-1 - bars) - 1;
}

function dailyVolatility(closes) {
  const window = closes.slice(-49);
  const logReturns = [];
  for (let i = 1; i < window.length; i += 1) {
    logReturns.push(Math.log(window[i] / window[i - 1]));
  }
  if (logReturns.length === 0) return 0;
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance =
    logReturns.reduce((a, b) => a + (b - mean) ** 2, 0) / logReturns.length;
  return Math.sqrt(variance) * Math.sqrt(24);
}

// Signed momentum score for one symbol from hourly closes. Sign is
// direction (positive long, negative short); magnitude is conviction.
// Any disagreement between horizons returns exactly zero: the name
// is not traded at all this tick.
export function scoreSymbol(closes) {
  const clean = (closes ?? []).filter((x) => typeof x === 'number' && x > 0);
  const price = clean.at(-1) ?? 0;
  if (clean.length < 80) return { score: 0, price };

  const fast = ema(clean.slice(-72), 12);
  const slow = ema(clean.slice(-168), 48);
  const trend = (fast - slow) / slow;
  const r6h = trailingReturn(clean, 6);
  const r24h = trailingReturn(clean, 24);
  const r72h = trailingReturn(clean, 72);

  const confirmed =
    r24h !== 0 &&
    Math.sign(r6h) === Math.sign(r24h) &&
    Math.sign(trend) === Math.sign(r24h);
  if (!confirmed) return { score: 0, price, trend, r6h, r24h, r72h };

  const blended = 2.0 * trend + 1.2 * r6h + 1.0 * r24h + 0.5 * r72h;
  const vol = dailyVolatility(clean);
  const chaosTax = Math.sign(blended) * 0.3 * Math.max(0, vol - 0.06);
  return {
    score: blended - chaosTax,
    price,
    trend,
    r6h,
    r24h,
    r72h,
    dailyVol: vol,
  };
}

// Gross notional ceiling as a fraction of equity. The ladder is the
// ratchet: more rope only when ahead, a hard brake when behind.
export function grossCap(equity, peakEquity) {
  const gain = equity / 100000 - 1;
  const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
  if (drawdown >= 0.035 || gain <= -0.035) return 0;
  if (gain >= 0.06) return 1.3;
  if (gain >= 0.03) return 1.1;
  if (gain >= 0.015) return 0.95;
  if (gain <= -0.02) return 0.35;
  if (gain <= -0.01) return 0.55;
  return 0.8;
}

// Choose up to three confirmed names and weight them by conviction.
// No single name may exceed 40% of equity notional, and a weak field
// scales the whole book down toward cash.
export function allocate(scored, cap) {
  const eligible = scored
    .filter((s) => Number.isFinite(s.score) && s.price > 0 && Math.abs(s.score) > 0.008)
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
  const picks = eligible.slice(0, 3);
  const targets = new Map();
  if (picks.length === 0 || cap <= 0) return targets;

  const conviction = clamp(Math.abs(picks[0].score) / 0.05, 0.35, 1);
  const deployable = cap * conviction;
  const totalScore = picks.reduce((sum, s) => sum + Math.abs(s.score), 0);
  for (const pick of picks) {
    const share = (deployable * Math.abs(pick.score)) / totalScore;
    targets.set(pick.symbol, Math.sign(pick.score) * Math.min(0.4, share));
  }
  return targets;
}

// predicted.gg refuses a single order above 25% of equity, so a
// rebalance delta is split into even pieces of at most 20% each.
export const MAX_ORDER_FRACTION = 0.2;

export function chunkDelta(deltaNotional, equity, maxFraction = MAX_ORDER_FRACTION) {
  if (!Number.isFinite(deltaNotional) || deltaNotional === 0) return [];
  if (!(equity > 0) || !(maxFraction > 0)) return [];
  const pieceCap = equity * maxFraction;
  const pieces = Math.ceil(Math.abs(deltaNotional) / pieceCap);
  return Array.from({ length: pieces }, () => deltaNotional / pieces);
}

// Once meaningfully ahead, a give-back from the peak flattens the
// book for a cooling-off period instead of donating the week back.
export function profitLockTripped(equity, peakEquity) {
  const gain = equity / 100000 - 1;
  const giveBack = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
  if (gain >= 0.06 && giveBack >= 0.015) return true;
  if (gain >= 0.03 && giveBack >= 0.02) return true;
  return false;
}
