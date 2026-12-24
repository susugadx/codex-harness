import assert from 'node:assert/strict';
import test from 'node:test';
import { estimatePhaseMemory } from '../scripts/lib/space-estimate.mjs';
import type { PhaseConditions, PhaseObservation } from '../scripts/lib/space-history.mjs';
import { memoryPressure } from '../scripts/lib/space-memory.mjs';

const conditions: PhaseConditions = { phase: 'compile', environment: 'win-x64', parallelism: 2,
  cache: 'cold', build: 'debug', dependencies: 'set1' };
const allowances = { measurementErrorBytes: 3, marginBytes: 7 };

function observation(id: string, changes: Partial<PhaseObservation> = {}): PhaseObservation {
  return { generation: id.repeat(64), conditions, plannedBytes: 200, outcome: 'success',
    interference: 'clear', physicalBytes: 60, commitBytes: 80, complete: true, ...changes };
}

function estimate(...rows: PhaseObservation[]) {
  return estimatePhaseMemory(conditions, rows, allowances);
}

test('初回と条件変更は推奨を出さず、一項目でも異なる世代は信頼度にも最大値にも混ぜない', () => {
  assert.equal(estimate().reason, 'no-match');
  const changes = [{ phase: 'test' }, { environment: 'wsl-x64' }, { parallelism: 1 },
    { cache: 'warm' }, { build: 'Debug' }, { dependencies: 'set2' }];
  const others = changes.map((change, i) => observation(String(i), {
    conditions: { ...conditions, ...change }, commitBytes: 9999,
  }));
  const first = estimate(...others);
  assert.equal(first.unmatched, 6);
  assert.equal(first.floorBytes, null);
  assert.equal(first.recommendedBytes, null);
  assert.equal(first.confidence, 'none');
  const mixed = estimate(...others, observation('a'));
  assert.equal(mixed.matched, 1);
  assert.equal(mixed.recommendedBytes, 90);
  assert.equal(mixed.confidence, 'low');
});

test('物理・コミットの大きい側の変動幅を一度加え、順序に依存せず現行の判定と比較できる', () => {
  const a = observation('a'), b = observation('b', { physicalBytes: 120 }), c = observation('c');
  assert.equal(estimate(a, b).confidence, 'low');
  const result = estimate(a, b, c);
  assert.deepEqual(estimate(c, b, a), result);
  assert.equal(result.confidence, 'moderate');
  assert.equal(result.physicalPeakBytes, 120);
  assert.equal(result.commitPeakBytes, 80);
  assert.equal(result.uncertainPlanBytes, null);
  assert.equal(result.spreadBytes, 40);
  assert.equal(result.recommendedBytes, 170);
  const sample = { availableBytes: 200, committedBytes: 10, commitLimitBytes: 220, pageFileBytes: 0, pageFileUsedBytes: 0 };
  assert.equal(memoryPressure(sample, [], a.plannedBytes).reason, 'physical-memory');
  assert.equal(memoryPressure(sample, [], result.recommendedBytes).reason, null);
  assert.equal(memoryPressure(sample, [{ memoryBytes: 30 }], result.recommendedBytes).reason, 'physical-memory');
  assert.equal(a.plannedBytes, 200);
});

test('不足・失敗・中断・結果不明は予定を下限に残し、途中の増分が大きければそちらも使う', () => {
  for (const outcome of ['shortage', 'failure', 'interrupted', 'unknown'] as const) {
    const row = observation('d', { outcome });
    const alone = estimate(row);
    assert.equal(alone.reason, 'no-reliable-peak');
    assert.equal(alone.floorBytes, 200);
    assert.equal(alone.recommendedBytes, null);
    const mixed = estimate(row, observation('a'), observation('b'), observation('c'));
    assert.equal(mixed.outcomes[outcome], 1);
    assert.equal(mixed.confidence, 'low');
    assert.equal(mixed.uncertainPlanBytes, 200);
    assert.equal(mixed.recommendedBytes, 210);
    assert.equal(estimate(observation('a'), { ...row, commitBytes: 250 }).recommendedBytes, 260);
  }
});

test('干渉・欠測・ゼロ増分は正常なピークと区別し、測れた側と予定を失わない', () => {
  const incomplete = observation('a', { complete: false, physicalBytes: 300, commitBytes: null });
  const missing = observation('b', { physicalBytes: null, commitBytes: null, complete: false });
  assert.equal(estimate(missing).physicalPeakBytes, null);
  assert.equal(estimate(missing).commitPeakBytes, null);
  const result = estimate(incomplete, missing, observation('c', { complete: false }),
    observation('d', { interference: 'unknown' }), observation('e', { interference: 'present' }),
    observation('f', { physicalBytes: 0, commitBytes: 0 }));
  assert.equal(result.reliable, 0);
  assert.equal(result.incomplete, 3);
  assert.deepEqual(result.interference, { clear: 4, unknown: 1, present: 1 });
  assert.equal(result.floorBytes, 300);
  assert.equal(result.recommendedBytes, null);
  assert.equal(estimate(incomplete, observation('c')).recommendedBytes, 310);
});

test('同一世代の再投入は条件や結果が変わっても重複とし、不正な履歴は読み飛ばさない', () => {
  const a = observation('a');
  assert.throws(() => estimate(a, a));
  assert.throws(() => estimate(a, { ...a, outcome: 'shortage', conditions: { ...conditions, parallelism: 3 } }));
  assert.throws(() => estimate(observation('A')));
  assert.throws(() => estimate({ ...a, conditions: { ...conditions, phase: '' } }));
  assert.throws(() => estimatePhaseMemory({ ...conditions, parallelism: 0 }, [], allowances));
  for (const change of [{ outcome: 'ok' }, { interference: null }, { complete: 1 }, { plannedBytes: 0 },
    { physicalBytes: '60' }, { commitBytes: undefined }]) {
    const invalid = observation('b');
    Object.assign(invalid, change);
    assert.throws(() => estimate(a, invalid));
  }
});

test('バイト単位の入力と合計の安全整数境界を検査し、余裕を切り詰めない', () => {
  for (const value of [-1, 0.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => estimate(observation('a', { commitBytes: value })));
    assert.throws(() => estimatePhaseMemory(conditions, [], { ...allowances, measurementErrorBytes: value }));
  }
  assert.throws(() => estimatePhaseMemory(conditions, [], { ...allowances, marginBytes: 0 }));
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(estimate(observation('a', { physicalBytes: max - 10 })).recommendedBytes, max);
  const overflow = estimate(observation('a', { physicalBytes: max - 9 }));
  assert.equal(overflow.reason, 'overflow');
  assert.equal(overflow.recommendedBytes, null);
});
