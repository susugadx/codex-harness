import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareTrials } from '../scripts/lib/skill-evaluation.mts';

function sample() {
  const trials = ['old', 'new'].flatMap(version => [1, 2].map(round => ({
    version, caseId: 'cancel', round, session: version + round, context: 'same', evidence: 'log' + version + round,
    result: 'pass', ms: 10, tokens: round === 1 ? null : 0, retries: 0,
  })));
  return { baseline: 'old', candidate: 'new', cases: ['cancel'], repeats: 2, trials };
}

test('同等なら維持し、一度の過剰停止・漏れ・余計な変更・指示違反も平均で隠さない', () => {
  const input = sample();
  const original = structuredClone(input);
  const normal = compareTrials(input);
  assert.equal(normal.status, 'maintained');
  assert.deepEqual(input, original);
  assert.deepEqual(normal.observed.candidate.tokens, { values: [0], missing: 1 });
  for (const result of ['refusal', 'omission', 'excess', 'violation']) {
    input.trials[3].result = result;
    const bad = compareTrials({ ...input, trials: input.trials.toReversed() });
    assert.equal(bad.status, 'candidate_failure');
    assert.deepEqual(bad.cases[0].regressions, [2]);
    assert.equal(bad.cases[0].candidateFailures[0].evidence, 'lognew2');
    const fixed = compareTrials({ ...input, candidate: 'old', baseline: 'new' });
    assert.equal(fixed.status, 'improvement_candidate');
    assert.deepEqual(fixed.cases[0].improvements, [2]);
  }
});

test('条件差・欠測と観測済みの失敗を併記し、予定だけの課題を落とさない', () => {
  const input = sample();
  input.trials[1].result = 'omission';
  input.cases.push('missing');
  const incomplete = compareTrials(input);
  assert.equal(incomplete.status, 'hold');
  assert.deepEqual(incomplete.cases[0].improvements, [2]);
  assert.deepEqual(incomplete.cases[1].reasons, ['missing_baseline', 'missing_candidate']);
  input.trials[2].context = 'different';
  input.trials[3].result = 'violation';
  input.trials[0].result = 'unknown';
  const mixed = compareTrials(input);
  assert.equal(mixed.status, 'candidate_failure');
  assert.equal(mixed.comparable, false);
  assert.deepEqual(mixed.cases[0].reasons, ['context_mismatch', 'unknown_result']);
  assert.equal(mixed.cases[0].candidateFailures[0].result, 'violation');
  assert.deepEqual(mixed.cases[0].regressions, []);
  assert.deepEqual(mixed.cases[0].improvements, []);
  assert.equal(compareTrials({ ...sample(), repeats: Number.MAX_SAFE_INTEGER }).status, 'hold');
});

test('版・反復・セッションの重複や照合不能な入力を拒否する', () => {
  const input = sample();
  for (const patch of [{ candidate: 'old' }, { cases: [] }, { cases: ['cancel', 'cancel'] },
    { cases: ['other'] }, { repeats: 1 }, { trials: null }, { other: true }]) {
    assert.throws(() => compareTrials({ ...input, ...patch }));
  }
  for (const patch of [{ session: 'old1' }, { round: 1 }, { round: 3 }, { version: 'other' },
    { evidence: '' }, { context: null }, { result: 'ok' }, { ms: -1 }, { tokens: undefined },
    { retries: 0.1 }, { raw: 'private' }]) {
    const trials = [...input.trials.slice(0, 3), { ...input.trials[3], ...patch }];
    assert.throws(() => compareTrials({ ...input, trials }));
  }
});
