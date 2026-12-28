import assert from 'node:assert';
import { allocate, chunkDelta, grossCap, profitLockTripped, scoreSymbol } from './strategy.mjs';

// Confirmed uptrend scores positive; choppy/flat scores ~0.
const up = Array.from({ length: 200 }, (_, i) => 100 * Math.exp(i * 0.002));
assert.ok(scoreSymbol(up).score > 0.01, 'uptrend positive');
const down = Array.from({ length: 200 }, (_, i) => 100 * Math.exp(-i * 0.002));
assert.ok(scoreSymbol(down).score < -0.01, 'downtrend negative');
const flat = Array.from({ length: 200 }, () => 100);
assert.strictEqual(scoreSymbol(flat).score, 0, 'flat disqualified');
// Reversal: long up then sharp 6h drop = horizons disagree = 0.
const rev = [...up.slice(0, 194), ...Array.from({ length: 6 }, (_, i) => up[193] * Math.exp(-0.01 * (i + 1)))];
assert.strictEqual(scoreSymbol(rev).score, 0, 'disagreement disqualified');

// Gross ratchet/brake ladder.
assert.strictEqual(grossCap(100000, 100000), 0.8);
assert.strictEqual(grossCap(103000, 103000), 1.1);
assert.strictEqual(grossCap(106000, 106000), 1.3);
assert.strictEqual(grossCap(99000, 100000), 0.55);
assert.strictEqual(grossCap(98000, 100000), 0.35);
assert.strictEqual(grossCap(96500, 100000), 0);
assert.strictEqual(grossCap(100000, 104000), 0);

// Allocation: top-3, per-name <=40%, sign preserved.
const scored = [
  { symbol: 'A', score: 0.06, price: 10 },
  { symbol: 'B', score: -0.04, price: 10 },
  { symbol: 'C', score: 0.03, price: 10 },
  { symbol: 'D', score: 0.02, price: 10 },
  { symbol: 'E', score: 0.001, price: 10 },
];
const alloc = allocate(scored, 0.8);
assert.strictEqual(alloc.size, 3);
assert.ok(alloc.get('A') > 0 && alloc.get('A') <= 0.4);
assert.ok(alloc.get('B') < 0);
assert.strictEqual(allocate(scored, 0).size, 0);

// Chunking under the 25% size cap.
assert.deepStrictEqual(chunkDelta(10000, 100000), [10000]);
const chunks = chunkDelta(85000, 100000);
assert.ok(chunks.length >= 5 && chunks.every((c) => Math.abs(c) <= 20000));
assert.ok(Math.abs(chunks.reduce((a, b) => a + b, 0) - 85000) < 1e-6);
assert.deepStrictEqual(chunkDelta(0, 100000), []);

// Profit lock.
assert.ok(profitLockTripped(104000, 106500));
assert.ok(!profitLockTripped(104000, 104500));
assert.ok(!profitLockTripped(100000, 103000));

console.log('all strategy tests passed');
