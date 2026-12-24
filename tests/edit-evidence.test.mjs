import test from 'node:test';
import assert from 'node:assert/strict';
import { checkEdit, finish, newWork, readLedger, reserve, reserveEdit, resumeLedger, settle, settleEdit }
  from '../scripts/lib/work.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../scripts/lib/target.mjs';
import { ledgerDirectory } from './helpers/ledger-directory.mjs';
import { completedRole } from './helpers/review-input.mjs';
import { evidence, fix, fixture, parent, workId } from './helpers/edit-fixture.mjs';

test('正式な新規 GitHub 案件は両方式で最新 HEAD のレビュー証拠が必要', t => {
  for (const reviewMode of ['two-source', 'four-source']) {
    const { dir, target } = fixture(t, { reviewMode }, 0);
    const input = evidence(readLedger(dir), target());
    if (reviewMode === 'four-source') {
      resumeLedger(dir, workId, work => {
        input.roles = [
          completedRole({ ...input, work }, 'harness-qa', 'qa', 'qa-report'),
          completedRole({ ...input, work }, 'harness-reviewer', 'reviewer', 'reviewer-report')
        ];
        return work;
      });
      input.work = readLedger(dir);
      input.edits = target();
    }
    const { reviews, ...omitted } = input;
    assert.deepEqual(finish(input).problems, []);
    for (const incomplete of [omitted, { ...omitted, reviews: undefined }, { ...omitted, reviews: null },
      { ...input, reviews: { ...reviews, head: 'b'.repeat(40) } }]) {
      const { problems, findingSummary } = finish(incomplete);
      assert.ok(problems.includes('最新 HEAD の必須 CI 未確認'));
      assert.equal(findingSummary.outcome, 'blocked');
    }
    if (reviewMode === 'four-source') {
      const legacy = { ...input.work };
      delete legacy.editBase;
      const { edits, ...legacyInput } = omitted;
      assert.deepEqual(finish({ ...legacyInput, work: legacy }).problems, []);
    }
  }
});

test('無変更は通し、未予約の変更と編集後に保存する写しを拒否', t => {
  const { root, dir, git, put, start, check, target } = fixture(t);
  const clean = evidence(readLedger(dir), target());
  assert.deepEqual(finish(clean).problems, []);
  assert.throws(() => check(parent));
  const copy = readLedger(dir);
  reserve(copy, { ...parent, editRoot: root });
  put('a', 'late');
  assert.throws(target, /unstaged/);
  git('add', 'a');
  assert.throws(target, /ownership/);
  assert.throws(() => start(parent), /ownership/);
  assert.throws(() => resumeLedger(dir, workId, () => copy), /save edit/);
  copy.attempts[0].writes = [];
  copy.attempts[0].state = 'completed';
  copy.attempts[0].changes = [['a', sha256('late')]];
  assert.throws(() => resumeLedger(dir, workId, () => copy), /save edit/);
  assert.deepEqual(readLedger(dir).attempts, []);
});

test('別の作業先だけで無変更の試行を回収した仕事と変更を戻した仕事を分ける', t => {
  const { root, dir, git, target } = fixture(t);
  const other = ledgerDirectory(t, 'other-tree-');
  git('clone', '-q', '--no-hardlinks', root, other);
  function run(id, text) {
    const request = { ...parent, id, role: 'worker', agent: 'dev', checkout: 'other', editRoot: other };
    if (text) Object.assign(request, { kind: 'fix', progress: sha256(id) });
    reserveEdit(dir, workId, request);
    const ticket = checkEdit(dir, { ...request, root: other, workId, paths: ['a'] });
    if (text) {
      writeFileSync(join(other, 'a'), text);
      git('-C', other, 'add', 'a');
    }
    settleEdit(dir, ticket, other, 'completed');
  }
  const before = target();
  run('clean');
  const clean = target();
  assert.notEqual(clean.history, before.history);
  assert.deepEqual(finish(evidence(readLedger(dir), clean)).problems, []);
  run('edit', 'changed');
  assert.throws(target, /ownership/);
  run('undo', 'base');
  assert.throws(target, /ownership/);
});

test('再開時に保存済みの親予約と担当・checkout・パスが一致する', t => {
  const { dir, git, put, start, check } = fixture(t);
  start(parent);
  const ticket = check(parent, ['a']);
  put('a', 'interrupted before staging');
  assert.deepEqual(check(parent, ['src/new']), ticket);
  const other = ledgerDirectory(t, 'unrelated-tree-');
  git('init', '-q', '--template=', other);

  for (const [label, change] of [
    ['試行', { id: 'wrong' }], ['担当', { agent: 'wrong' }], ['checkout', { checkout: 'wrong' }],
    ['役', { role: 'worker' }], ['仕事', { workId: 'wrong' }],
    ['対象パス', { paths: ['src2'] }], ['Git ルート', { root: other }]
  ]) {
    const { paths = ['a'], ...request } = change;
    assert.throws(() => check({ ...parent, ...request }, paths), label);
  }
  assert.equal(readLedger(dir).attempts[0].state, 'running');
});

test('ステージ前と予約外の修正を拒否し、修正済みの範囲だけ回収する', t => {
  const { dir, git, put, start, check, collect, target } = fixture(t);
  start(parent);
  const first = check(parent, ['a', 'src/new']);
  put('a', 'first');
  put('src/new', 'added');
  assert.throws(() => collect(first), /unstaged/);
  git('add', 'a', 'src/new');
  assert.throws(target);
  collect(first);
  assert.throws(() => check(parent));
  assert.throws(() => target(['a']), /ownership/);
  git('commit', '-qm', 'first');

  start(fix);
  const next = check(fix, ['src/new']);
  put('a', 'outside');
  git('add', 'a');
  assert.throws(() => collect(next), /ownership/);
  assert.equal(readLedger(dir).attempts[1].state, 'running');
  put('a', 'first');
  put('src/new', 'fixed');
  git('add', 'a', 'src/new');
  collect(next);
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);

  put('src/new', 'later');
  git('add', 'src/new');
  assert.throws(target, /ownership/);
});

test('受入では現在の回収結果を照合し、欠測・旧版・別履歴を保留する', t => {
  const { dir, git, put, start, check, collect, target } = fixture(t);
  start(parent);
  const first = check(parent, ['a']);
  put('a', 'first');
  git('add', 'a');
  collect(first);
  const initial = target();
  start(fix);
  const next = check(fix, ['src/b']);
  put('src/b', 'fixed');
  git('add', 'src/b');
  collect(next);
  const edits = target();
  const work = readLedger(dir);
  assert.deepEqual(finish(evidence(work, edits)).problems, []);

  for (const [label, invalid] of [
    ['照合結果なし', null],
    ['前の回収結果', initial],
    ['別の履歴', { ...edits, history: sha256('other') }]
  ]) {
    const input = evidence(work, edits);
    if (invalid) input.edits = invalid;
    else delete input.edits;
    assert.equal(finish(input).findingSummary.outcome, 'blocked', label);
  }
  const altered = readLedger(dir);
  delete altered.editBase;
  const missing = evidence(altered, edits);
  delete missing.edits;
  assert.equal(finish(missing).findingSummary.outcome, 'blocked');
  const copy = structuredClone(work);
  copy.attempts[0].agent = 'other';
  assert.equal(finish(evidence(copy, edits)).findingSummary.outcome, 'blocked');
  assert.deepEqual(target(), edits);
});

test('設計に参加した調査担当は独立確認に使えない。保存済みの役も照合', () => {
  const work = newWork(workId, {}, 0);
  const targetId = sha256('target');
  reserve(work, { role: 'explorer', id: 'design', agent: 'advisor', design: true }, 0);
  settle(work, 'design', 'completed', 1);
  assert.throws(() => reserve(work, { role: 'harness-qa', id: 'qa', agent: 'advisor', targetId }, 1), /independent/);
  const input = evidence(work, { targetId });
  delete input.edits;
  input.roles = [completedRole(input, 'harness-qa', 'qa', 'qa-output'),
    completedRole(input, 'harness-reviewer', 'review', 'review-output')];
  assert.deepEqual(finish(input).problems, []);
  work.attempts[0].agent = 'qa';
  assert.equal(finish(input).findingSummary.outcome, 'blocked');
});

test('保存済み作業名がない試行から編集権限や固定対象を認定しない', t => {
  const { dir, start, check, collect, target } = fixture(t);
  start(parent);
  const ticket = check(parent);
  const working = readLedger(dir);
  const removeTask = work => {
    delete work.attempts[0].task;
    writeFileSync(join(dir, 'work.json'), JSON.stringify(work));
  };
  removeTask(structuredClone(working));
  assert.throws(() => check(parent));
  writeFileSync(join(dir, 'work.json'), JSON.stringify(working));
  collect(ticket);
  target();
  removeTask(readLedger(dir));
  assert.throws(() => target());
});
