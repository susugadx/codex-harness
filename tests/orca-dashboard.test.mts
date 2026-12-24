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
import { renderDashboard } from '../scripts/lib/dashboard.mjs';
import { completedRole, externalReviews } from './helpers/review-input.mts';

const selected = { workId: 'order', start: 1, runId: 'run_demo' };
const run = { runId: selected.runId, tasks: [
  { id: 'task_a', status: 'dispatched', dispatchId: 'ctx_1', title: 'PRIVATE' },
  { id: 'task_b', status: 'pending', deps: '["task_a"]', assignee: 'PRIVATE' },
] };
const ledger = () => newWork(selected.workId, { reviewMode: 'two-source' }, selected.start);

test('依存解除後は旧担当を表示せず、別Run、欠測、不正な依存から完了を推測しない', () => {
  const show = (run: unknown) => statusItems(selected, { work: ledger(), run });
  assert.equal(show({ ...run, tasks: [] })[0].stage, '取得時点でタスク0件');
  const items = show(run);
  assert.match(items[0].revision, /ctx_1/);
  assert.match(items[1].stage, /未完了.*task_a/);
  assert.doesNotMatch(JSON.stringify(items), /PRIVATE/);
  const next = { ...run, tasks: [{ id: 'task_a', status: 'completed' }, { ...run.tasks[1], status: 'ready' }] };
  const held = statusItems(selected, { work: ledger(), run: next, current: { hold: 'user' } });
  assert.equal(held[1].stage, 'Orca 側の準備完了');
  assert.equal(held.at(-1)?.stage, '本人の停止指示');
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
  const add = (task: string, id: string, dependsOn: string[], fix = false) => {
    reserve(work, { id, task, agent: 'dev', role: 'explorer', dependsOn,
      ...(fix ? { kind: 'fix', progress: 'a'.repeat(64) } : {}) });
    settle(work, id, 'completed');
  };
  const stage = (id: string) => {
    const item = statusItems(selected, { work, run }).find(item => item.id === id);
    assert.ok(item);
    return item.stage;
  };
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
  const stages = (current: unknown) => statusItems(selected, { work, current })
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
  const check = (change: Parameters<typeof statusItems>[1] = {}) => inspection({ ...state, ...change });
  assert.equal(check().stage, '技術完了・受け入れ待ち');
  assert.match(check().review ?? '', /local-review　0件/);
  const previous = [{ source: 'local-review', rawRef: 'older', number: 1, severity: 'P2',
    cause: 'PRIVATE', workId: work.workId, targetId: 'd'.repeat(64) }];
  const carried = check({ record: { reviewRound: 2, input: { ...input, reviews: { ...input.reviews, previous } } } });
  assert.match(carried.review ?? '', /local-review　0件[\s\S]*過去分含む.*未解決1件/);
  assert.match(page(carried), /local-review　0件\ncloud-review　0件\n所見（過去分含む）1件.*未解決1件/);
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
  const { cloud, ...rest } = input.reviews;
  const reviews = { ...rest, ci: { ...rest.ci, passed: false } };
  const failed = check({ record: { reviewRound: 2, input: { ...input, reviews } } });
  assert.match(failed.stage, /必須 CI 未確認/);
  assert.match(failed.review ?? '', /cloud-review　未実施/);
  assert.doesNotMatch(failed.review ?? '', /harness-/);
});

function inspection(state: Parameters<typeof statusItems>[1]) {
  const item = statusItems(selected, state).at(-1);
  assert.ok(item);
  assert.equal(item.id, '検査');
  return item;
}

function fourSources() {
  const work = newWork(selected.workId, { reviewMode: 'four-source' }, selected.start);
  const targetId = 'a'.repeat(64);
  const qa = completedRole({ work, targetId }, 'harness-qa', 'qa', 'PRIVATE');
  const reviewer = completedRole({ work, targetId }, 'harness-reviewer', 'reviewer', 'review');
  const { reviewMode, ...legacy } = work;
  const current = { reviewRound: 1, targetId, head: 'b'.repeat(40) };
  const reviews = externalReviews({ workId: selected.workId, targetId, head: current.head,
    localRef: 'local', cloudRef: 'cloud', mappingEvidence: 'tree', ciEvidence: 'CI' });
  const input = { targetId, roles: [qa, reviewer], requiredTests: ['suite'],
    tests: [{ name: 'suite', targetId, source: 'process', exit: 0, count: 1 }] };
  return { work, legacy, current, reviews, input, qa, reviewer };
}

function page(item: ReturnType<typeof inspection>) {
  const html = renderDashboard({ title: '試験', updatedAt: '本日', items: [item] });
  assert.doesNotMatch(html, /PRIVATE|undefined|null|NaN/);
  return html;
}

test('方式未記録の判定と必須CIの保留を表示し、状態のない経路の成功や0件を補わない', () => {
  const { legacy: work, current, reviews, input } = fourSources();
  const evidence = { ...input, work, reviews, findingDispositions: [] };
  const record = { reviewRound: 1, input: evidence };
  const state = { work, current, record };
  const clean = inspection(state);
  assert.equal(clean.stage, '技術完了・受け入れ待ち');
  assert.match(page(clean), /<dd>技術完了・受け入れ待ち<\/dd>/);
  assert.match(clean.review ?? '', /経路別.*未確認/);
  assert.doesNotMatch(page(clean), /0件/);
  const failed = inspection({ ...state, record: { ...record, input: { ...evidence,
    reviews: { ...reviews, ci: { ...reviews.ci, passed: false } } } } });
  assert.equal(failed.stage, '未完了・判断待ち\n最新 HEAD の必須 CI 未確認');
  assert.match(page(failed), /必須 CI 未確認/);
  const outstanding = inspection({ ...state, record: { ...record,
    input: { ...evidence, outstanding: ['PRIVATE', { private: true }, 0] } } });
  assert.equal(outstanding.stage, '未完了・判断待ち');
  assert.match(page(outstanding), /未完了・判断待ち/);
  for (const change of [{ head: 'c'.repeat(40) }, { reviewRound: 2 }, { targetId: 'd'.repeat(64) }]) {
    const stale = inspection({ ...state, current: { ...current, ...change } });
    assert.equal(stale.stage, '取得不能・未確認');
    assert.doesNotMatch(page(stale), /技術完了/);
  }
  for (const hold of ['user', 'design', 'approval']) {
    const paused = inspection({ ...state, current: { ...current, hold } });
    assert.doesNotMatch(page(paused), /技術完了/);
    assert.match(paused.stage, /停止指示|再評価中|承認待ち/);
  }
});

test('経路別の状態がなければ正数は記録件数だけを示し、明示4経路では未実施と0件を区別する', () => {
  const { legacy, work, current, reviews, input } = fourSources();
  const { cloud, ...rest } = reviews;
  const local = { ...reviews.local, count: 1, findings: [{ severity: 'P3', cause: 'PRIVATE' }] };
  const show = (ledger: typeof legacy) => inspection({ work: ledger, current, record: { reviewRound: 1,
    input: { ...input, work: ledger, reviews: { ...rest, local }, findingDispositions: [] } } });
  const older = show(legacy);
  assert.equal(older.stage, '未完了・判断待ち');
  assert.match(page(older), /経路別.*未確認[\s\S]*local-review　記録1件/);
  assert.doesNotMatch(page(older), /(?:harness-qa|harness-reviewer|cloud-review)　/);
  assert.match(page(older), /過去分含む.*修正済み0件.*未解決1件/);
  const newer = show(work);
  assert.match(page(newer), /harness-qa　0件\nharness-reviewer　0件\nlocal-review　1件\ncloud-review　未実施/);
  assert.match(page(newer), /過去分含む.*修正済み0件.*受容0件.*未解決1件/);
});

test('集計のない終了判定を保ち、簡易集計から修正済み・未解決件数を推定しない', () => {
  const { work, legacy, current, input, qa, reviewer } = fourSources();
  const finding = { severity: 'minor', location: 'PRIVATE', condition: 'PRIVATE' };
  for (const ledger of [legacy, work]) {
    const state = { work: ledger, current: { ...current, head: null } };
    const record = { reviewRound: 1, input: { ...input, work: ledger } };
    const clean = inspection({ ...state, record });
    assert.equal(clean.stage, '技術完了・受け入れ待ち');
    assert.match(page(clean), /レビューの経過・検証<\/dt><dd>.*未確認/);
    assert.doesNotMatch(page(clean), /0件/);
    const failed = inspection({ ...state, record: { ...record, input: { ...record.input, tests: [] } } });
    assert.match(page(failed), /未完了・判断待ち\n最新対象の必須テスト不足/);
    const simple = inspection({ ...state, record: { ...record, input: { ...record.input,
      roles: [{ ...qa, findings: [finding], count: 1 }, reviewer], findingDispositions: [] } } });
    assert.equal(simple.stage, '未完了・判断待ち');
    assert.match(page(simple), /経路別.*未確認[\s\S]*所見1件.*受容0件/);
    assert.doesNotMatch(page(simple), /修正済み|未解決|過去分含む/);
  }
});

test('CLIは旧台帳の判定を表示し、追加ファイルが上限を超えたら成功を残さない', t => {
  const dir = ledgerDirectory(t, 'dashboard-legacy-');
  const { legacy: work, current, input, reviews } = fourSources();
  writeFileSync(join(dir, 'work.json'), JSON.stringify(work));
  const record = { reviewRound: 1, input: { ...input, work, reviews, findingDispositions: [] } };
  const files = [
    { name: 'dashboard-current.json', data: current },
    { name: 'dashboard-review.json', data: record },
  ];
  const show = () => {
    const result = spawnSync(process.execPath, ['scripts/orca-dashboard.mjs', process.execPath,
      selected.runId, dir], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout, /PRIVATE/);
    return result.stdout;
  };
  for (const { name, data } of files) {
    const json = JSON.stringify(data);
    writeFileSync(join(dir, name), json + ' '.repeat(2 ** 21 - Buffer.byteLength(json)));
  }
  assert.match(show(), /技術完了・受け入れ待ち[\s\S]*経路別.*未確認/);
  for (const { name, data } of files) {
    writeFileSync(join(dir, name), ' ', { flag: 'a' });
    const html = show();
    assert.doesNotMatch(html, /技術完了/);
    assert.match(html, /<span class="id">検査<\/span>[\s\S]*取得不能・未確認/);
    writeFileSync(join(dir, name), JSON.stringify(data));
  }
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
    const [path]: unknown[] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) });
    assert.ok(Buffer.isBuffer(path));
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
