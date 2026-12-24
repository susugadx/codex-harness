import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentDependencies, latestTrials, ledgerRoles, taskKey, validTrialRole,
  type Contributor, type DependencyTrial } from '../scripts/lib/work-trials.mjs';

test('2経路の役を検証すると検査担当が除かれ、4経路では検査担当を扱える', () => {
  const roles: Contributor[] = ledgerRoles('two-source');
  assert.deepEqual(roles, ['parent', 'worker', 'explorer']);
  assert.equal(validTrialRole('two-source', 'harness-qa'), false);
  assert.equal(validTrialRole('four-source', 'harness-qa'), true);
  assert.equal(validTrialRole('four-source', ['worker']), false);
});

test('最新試行は予約した行そのもの。値だけ同じ複製で依存を満たさない', () => {
  const rows = [
    { id: 'input', role: 'explorer', task: 'read', state: 'completed', agent: 'one', dependsOn: [] },
    { id: 'output', role: 'worker', task: 'write', state: 'completed', agent: 'two', dependsOn: ['input'] },
  ] satisfies DependencyTrialWithAgent[];
  const latest = latestTrials(rows);
  const key = taskKey('explorer', 'read');
  assert.equal(latest.get(key), rows[0]);
  assert.equal(latest.get(key)?.agent, 'one');
  assert.deepEqual([...currentDependencies(rows, latest)], ['input', 'output']);
  latest.set(key, { ...rows[0] });
  assert.deepEqual([...currentDependencies(rows, latest)], []);
});

type DependencyTrialWithAgent = DependencyTrial & { agent: string };

test('対象不明と対象指定なしを区別し、古い検査の依存先まで失効させる', () => {
  const rows = [
    { id: 'qa', role: 'harness-qa', task: 'quality', state: 'completed', targetId: 'A', dependsOn: [] },
    { id: 'fix', role: 'parent', task: 'fix', state: 'completed', dependsOn: ['qa'] },
  ] satisfies DependencyTrial[];
  const latest = latestTrials(rows);
  assert.deepEqual([...currentDependencies(rows, latest)], ['qa', 'fix']);
  assert.deepEqual([...currentDependencies(rows, latest, 'A')], ['qa', 'fix']);
  assert.deepEqual([...currentDependencies(rows, latest, 'B')], []);
  assert.deepEqual([...currentDependencies(rows, latest, Symbol('unknown'))], []);
});
