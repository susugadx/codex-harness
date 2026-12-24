import test from 'node:test';
import assert from 'node:assert/strict';
import { spaceLevel } from '../scripts/lib/space-level.mjs';

const GiB = 1024 ** 3;

test('空きから既存予約と新規予定を引いた後の各境界と、その1バイト手前', () => {
  for (const [threshold, at, below] of [
    [50, 'normal', 'suggest'],
    [30, 'suggest', 'warn'],
    [20, 'warn', 'limit'],
    [10, 'limit', 'hold'],
    [5, 'hold', 'recover'],
  ] as const) {
    const free = (threshold + 7) * GiB;
    assert.deepEqual(spaceLevel(free, 3 * GiB, 4 * GiB), { remainingBytes: threshold * GiB, level: at });
    assert.deepEqual(spaceLevel(free - 1, 3 * GiB, 4 * GiB), { remainingBytes: threshold * GiB - 1, level: below });
  }
});

test('同じ実測値でも他案件の予約と今回の予定量で判定が変わる', () => {
  assert.equal(spaceLevel(26 * GiB, 0, 0).level, 'warn');
  assert.deepEqual(spaceLevel(26 * GiB, 0, 8 * GiB), { remainingBytes: 18 * GiB, level: 'limit' });
  assert.deepEqual(spaceLevel(26 * GiB, 8 * GiB, 8 * GiB), { remainingBytes: 10 * GiB, level: 'limit' });
  assert.deepEqual(spaceLevel(26 * GiB, 8 * GiB, 10 * GiB), { remainingBytes: 8 * GiB, level: 'hold' });
  assert.deepEqual(spaceLevel(0, 0, 0), { remainingBytes: 0, level: 'recover' });
  assert.deepEqual(spaceLevel(1, 1, 1), { remainingBytes: -1, level: 'recover' });
});

test('実測、予約、予定の欠測・不正と合計の精度不足は空き不明として扱う', () => {
  const unknown = { remainingBytes: null, level: 'unknown' };
  for (const value of [null, undefined, '0', false, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(spaceLevel(value, 0, 0), unknown);
    assert.deepEqual(spaceLevel(60 * GiB, value, 0), unknown);
    assert.deepEqual(spaceLevel(60 * GiB, 0, value), unknown);
  }
  assert.deepEqual(spaceLevel(60 * GiB, Number.MAX_SAFE_INTEGER, 1), unknown);
});
