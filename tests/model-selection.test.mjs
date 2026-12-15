import test from 'node:test';
import assert from 'node:assert/strict';
import { agentRecommendation, astraProbeStatus } from '../scripts/lib/model-selection.mjs';

const candidate = { model: 'gpt-6.3-astra', effort: 'high' };
const probe = {
  environment: 'desktop-1', availability: 'selectable',
  request: { ...candidate, role: 'explorer', attempt: 'probe-1' },
  launch: { state: 'started', child: 'child-1', attempt: 'probe-1', turn: 'turn-1' },
  saved: { ...candidate, child: 'child-1', turn: 'turn-1' },
  acceptance: { accepted: true, attempt: 'probe-1', turn: 'turn-1' },
};
const hard = { role: 'worker', difficulty: 'hard', environment: 'desktop-1' };

test('難題は初回も環境更新後も Astra 6.3 High を選び、照合状態を区別する', () => {
  for (const role of ['worker', 'explorer']) {
    const request = { ...hard, role };
    for (const priorRole of ['worker', 'explorer']) {
      const record = { ...probe, request: { ...probe.request, role: priorRole } };
      assert.deepEqual(agentRecommendation({ ...request, probe: record }), { ...candidate, probeStatus: 'verified' });
    }
    for (const record of [undefined, { environment: hard.environment, availability: 'selectable' },
      { ...probe, environment: 'old' }, { environment: 'old', availability: 'unsupported' }]) {
      assert.deepEqual(agentRecommendation({ ...request, probe: record }), { ...candidate, probeStatus: 'unobserved' });
    }
    assert.deepEqual(agentRecommendation({ ...request, probe: { environment: hard.environment, availability: 'unsupported' } }),
      { model: 'gpt-6.2-astra', effort: 'high', probeStatus: 'unsupported' });
  }
});

test('候補一覧・要求・起動・保存・成果受入の違いを保持して保留する', () => {
  for (const [override, expected] of [
    [{ availability: 'blocked' }, 'blocked'],
    [{ request: null }, 'unverified'],
    [{ request: { ...probe.request, role: 'parent' } }, 'unverified'],
    [{ request: { ...probe.request, role: 'worker', model: 'gpt-6.2-astra' } }, 'unverified'],
    [{ request: { ...probe.request, role: 'worker', effort: 'medium' } }, 'unverified'],
    [{ request: { ...probe.request, role: 'worker' }, saved: null }, 'missing-turn'],
    [{ launch: { state: 'failed', attempt: 'probe-1' } }, 'launch-failed'],
    [{ availability: undefined, launch: { state: 'failed', attempt: 'probe-1' } }, 'launch-failed'],
    [{ availability: 'unsupported' }, 'mismatch'],
    [{ launch: { state: 'failed', attempt: 'old-attempt' } }, 'mismatch'],
    [{ saved: null }, 'missing-turn'],
    [{ saved: { ...probe.saved, child: 'other-child' } }, 'mismatch'],
    [{ saved: { ...probe.saved, effort: 'medium' } }, 'mismatch'],
    [{ saved: { ...probe.saved, model: 'gpt-6.2-astra' } }, 'mismatch'],
    [{ acceptance: null }, 'unverified'],
    [{ acceptance: { ...probe.acceptance, turn: 'old-turn' } }, 'unverified'],
    [{ saved: { ...probe.saved, turn: 'old-turn' } }, 'mismatch'],
    [{ launch: { ...probe.launch, attempt: 'old-attempt' } }, 'mismatch'],
    [{ launch: { ...probe.launch, model: 'gpt-6.2-astra' } }, 'mismatch'],
  ]) {
    assert.equal(astraProbeStatus(probe.environment, { ...probe, ...override }), expected);
    for (const role of ['worker', 'explorer']) {
      assert.deepEqual(agentRecommendation({ ...hard, role, probe: { ...probe, ...override } }), { model: null, reason: expected });
    }
  }
});

test('親の選択を維持し、子の確認状態や推奨で補完しない', () => {
  const parent = { role: 'parent', parentModel: candidate.model, parentEffort: 'high' };
  assert.deepEqual(agentRecommendation(parent), candidate);
  for (const parentModel of [candidate.model, 'gpt-6.2-sol']) {
    for (const parentEffort of ['medium', 'high', 'xhigh']) {
      assert.deepEqual(agentRecommendation({ ...parent, parentModel, parentEffort, parentSpeed: 'fast', probe }),
        { model: parentModel, effort: parentEffort, speed: 'fast' });
    }
  }
  for (const invalid of [{ parentModel: undefined }, { parentEffort: '' }, { parentSpeed: null },
    { parentSpeed: ' ' }, { parentModel: 42 }, { parentEffort: ' high' }]) {
    assert.throws(() => agentRecommendation({ ...parent, ...invalid }), /parent selection required/);
  }
});

test('難題も親が直接担当でき、ローカルレビューだけを Sol 6.2 Low に固定する', () => {
  assert.throws(() => agentRecommendation({ ...hard, difficulty: 'unknown', direct: true }), /invalid task difficulty/);
  for (const role of ['worker', 'explorer']) {
    assert.deepEqual(agentRecommendation({ ...hard, role, direct: true }),
      { model: null, reason: 'parent-direct' });
  }
  assert.deepEqual(agentRecommendation({ role: 'local-review', probe, direct: true }),
    { model: 'gpt-6.2-sol', effort: 'low' });
  for (const role of ['harness-qa', 'harness-reviewer']) {
    assert.deepEqual(agentRecommendation({ role, probe, direct: true }), { model: 'gpt-6.2-sol', effort: 'high' });
  }
});

test('小問は親の直接照会で済み、判明した原因を次の担当へ引き継げる', () => {
  const role = 'worker';
  assert.equal(agentRecommendation({ role, difficulty: 'bounded', direct: true }).model, null);
  assert.equal(agentRecommendation({ role, difficulty: 'bounded' }).model, 'gpt-6-luna');
  assert.equal(agentRecommendation({ role, difficulty: 'specified' }).model, 'gpt-6.1-terra');
  assert.equal(agentRecommendation({ role, difficulty: 'complex' }).model, 'gpt-6.2-sol');
});
