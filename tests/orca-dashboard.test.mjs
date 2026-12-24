import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { createLedger, newWork, reserve, resumeLedger, settle } from '../scripts/lib/work.mjs';
import { statusItems } from '../scripts/lib/orca-status.mjs';
import { ledgerDirectory } from './helpers/ledger-directory.mts';
import { externalReviews } from './helpers/review-input.mts';

const selected = { workId: 'order', start: 1, runId: 'run_demo' };
const run = { runId: selected.runId, tasks: [
  { id: 'task_a', status: 'dispatched', dispatchId: 'ctx_1', title: 'PRIVATE' },
  { id: 'task_b', status: 'pending', deps: '["task_a"]', assignee: 'PRIVATE' },
] };
const ledger = () => newWork(selected.workId, { reviewMode: 'two-source' }, selected.start);

test('依存解除後は旧担当を表示せず、別Run、欠測、不正な依存から完了を推測しない', () => {
  const show = run => statusItems(selected, { work: ledger(), run });
  assert.equal(show({ ...run, tasks: [] })[0].stage, '取得時点でタスク0件');
  const items = show(run);
  assert.match(items[0].revision, /ctx_1/);
  assert.match(items[1].stage, /未完了.*task_a/);
  assert.doesNotMatch(JSON.stringify(items), /PRIVATE/);
  const next = structuredClone(run);
  next.tasks[0] = { id: 'task_a', status: 'completed' };
  next.tasks[1].status = 'ready';
  const held = statusItems(selected, { work: ledger(), run: next, current: { hold: 'user' } });
  assert.equal(held[1].stage, 'Orca 側の準備完了');
  assert.equal(held.at(-1).stage, '本人の停止指示');
  assert.doesNotMatch(JSON.stringify(show(next)), /ctx_1/);
  assert.ok(show(next).every(item => !item.acceptance));
  for (const invalid of [null, { ...next, runId: 'run_other' },
    { ...run, tasks: [run.tasks[0], run.tasks[0]] },
    { ...run, tasks: [{ ...run.tasks[1], deps: 'bad' }] }]) {
    assert.match(show(invalid)[0].stage, /未確認/);
  }
});

test('元の試行を更新したら依存先を再確認し、新しい入力で回収して初めて戻る', () => {
  const work = ledger();
  const add = (task, id, dependsOn, fix) => {
    reserve(work, { id, task, agent: 'dev', role: 'explorer', dependsOn,
      ...(fix ? { kind: 'fix', progress: 'a'.repeat(64) } : {}) });
    settle(work, id, 'completed');
  };
  const stage = id => statusItems(selected, { work, run }).find(item => item.id === id).stage;
  add('definition', 'a1', []);
  add('verify', 'b1', ['a1']);
  assert.equal(stage('b1'), '回収済み');
  add('definition', 'a2', [], true);
  assert.match(stage('b1'), /再確認/);
  add('verify', 'b2', ['a2'], true);
  assert.equal(stage('b2'), '回収済み');
});

test('検査とその依存先は対象版を取得できたときだけ現行と確認する', () => {
  const work = newWork(selected.workId, { reviewMode: 'four-source' }, selected.start);
  const targetId = 'a'.repeat(64);
  reserve(work, { id: 'qa', role: 'harness-qa', agent: 'qa', targetId });
  settle(work, 'qa', 'completed');
  reserve(work, { id: 'follow', role: 'explorer', agent: 'dev', dependsOn: ['qa'] });
  settle(work, 'follow', 'completed');
  const stages = current => statusItems(selected, { work, current })
    .filter(item => ['qa', 'follow'].includes(item.id)).map(item => item.stage);
  assert.deepEqual(stages({ targetId }), ['回収済み', '回収済み']);
  for (const current of [null, { targetId: 'b'.repeat(64) }]) {
    assert.equal(stages(current).filter(stage => stage.includes('再確認')).length, 2);
  }
});

test('finishの最新判定だけを表示し、検査回・版・仕事のずれや入力欠落で以前の成功を使わない', () => {
  const work = ledger();
  const targetId = 'a'.repeat(64);
  const current = { targetId, reviewRound: 2, head: 'b'.repeat(40) };
  const input = { work, targetId, requiredTests: ['suite'], findingDispositions: [],
    tests: [{ name: 'suite', targetId, source: 'process', exit: 0, count: 1 }],
    reviews: externalReviews({ workId: work.workId, targetId, head: 'b'.repeat(40),
      localRef: 'PRIVATE', cloudRef: 'cloud', mappingEvidence: 'tree', ciEvidence: 'CI' }) };
  const state = { work, current, record: { reviewRound: 2, input } };
  const check = change => statusItems(selected, { ...state, ...change }).at(-1);
  assert.equal(check().stage, '技術完了・受け入れ待ち');
  assert.match(check().review, /local-review　0件/);
  const previous = [{ source: 'local-review', rawRef: 'older', number: 1, severity: 'P2',
    cause: 'PRIVATE', workId: work.workId, targetId: 'd'.repeat(64) }];
  const carried = check({ record: { reviewRound: 2, input: { ...input, reviews: { ...input.reviews, previous } } } });
  assert.match(carried.review, /local-review　0件[\s\S]*過去分含む.*未解決1件/);
  assert.doesNotMatch(JSON.stringify(check()), /PRIVATE/);
  assert.equal(check({ current: { ...current, hold: 'user' } }).stage, '本人の停止指示');
  const halted = check({ work: null, current: { ...current, hold: 'user' } });
  assert.equal(halted.stage, '本人の停止指示');
  assert.match(halted.next, /明示的な再開/);
  assert.equal(halted.review, undefined);
  assert.match(check({ current: { hold: 'design' }, record: null }).stage, /設計を再評価/);
  for (const invalid of [{ record: null }, { current: { ...current, reviewRound: 3 } },
    { current: { ...current, head: 'c'.repeat(40) } },
    { current: { ...current, targetId: 'd'.repeat(64) } }, { work: { ...work, start: 3 } },
    { work: { ...work, deadline: 123 } }]) {
    assert.match(check(invalid).stage, /未確認/);
  }
  delete input.reviews.cloud;
  input.reviews.ci.passed = false;
  assert.match(check().stage, /必須 CI 未確認/);
  assert.match(check().review, /cloud-review　未実施/);
});

test('CLIは取得できないOrcaと台帳を分け、指定台帳の保存で同じHTMLを更新する', async t => {
  const dir = ledgerDirectory(t, 'dashboard-');
  createLedger(dir, selected.workId, { reviewMode: 'two-source' }, selected.start);
  const args = ['scripts/orca-dashboard.mjs', process.execPath, selected.runId, dir];
  const onceOnly = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(onceOnly.status, 0, onceOnly.stderr);
  assert.match(onceOnly.stdout, /取得不能/);
  assert.doesNotMatch(onceOnly.stdout, /http-equiv="refresh"/);
  const child = spawn(process.execPath, [...args, '--live'], { windowsHide: true });
  try {
    const [path] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) });
    const read = () => readFileSync(path.toString().trim(), 'utf8');
    assert.match(read(), /http-equiv="refresh"/);
    writeFileSync(join(dir, 'dashboard-review.json'), 'PRIVATE');
    resumeLedger(dir, selected.workId, work => {
      reserve(work, { id: 'test1', task: 'inspect', role: 'explorer', agent: 'dev' });
      settle(work, 'test1', 'stopped');
      return work;
    });
    for (let i = 0; i < 100 && !read().includes('test1'); ++i) await wait(100);
    assert.match(read(), /<dd>停止<\/dd>/);
    assert.doesNotMatch(read(), /PRIVATE/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }
  }
});
