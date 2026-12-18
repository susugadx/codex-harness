import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkEdit, checkEditTarget, createLedger, finish, newWork, readLedger, reserve,
  reserveEdit, resumeLedger, settle, settleEdit } from '../scripts/lib/work.mjs';
import { editSnapshot, sha256 } from '../scripts/lib/target.mjs';
import { ledgerDirectory } from './helpers/ledger-directory.mjs';
import { completedRole, externalReviews } from './helpers/review-input.mjs';

const workId = 'sample';
const parent = { id: 'first', role: 'parent', agent: 'lead', task: 'code', checkout: 'one', writes: ['a', 'src'] };
const fix = { ...parent, kind: 'fix', progress: sha256('issue'), id: 'fix', writes: ['src'] };

function fixture(t, options = {}, startTime) {
  const root = ledgerDirectory(t, 'edit-tree-');
  const dir = ledgerDirectory(t, 'edit-ledger-');
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  const put = (path, text) => writeFileSync(join(root, path), text);
  git('init', '-q', '-b', 'main', '--template=');
  mkdirSync(join(root, 'src'));
  put('a', 'base');
  put('src/b', 'text');
  git('add', 'a', 'src');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  createLedger(dir, workId, { reviewMode: 'two-source', editBase: base, ...options }, startTime);
  const start = request => reserveEdit(dir, workId, { ...request, editRoot: root });
  const check = (request, paths = request.writes) => checkEdit(dir, { workId, root, ...request, paths });
  const collect = (ticket, state = 'completed', recheck) => settleEdit(dir, ticket, root, state, recheck);
  const target = (scope = ['a', 'src'], compare) => checkEditTarget(dir, workId, root, scope, compare);
  const complete = request => resumeLedger(dir, workId, work => {
    reserve(work, { role: 'explorer', agent: 'reader', ...request });
    settle(work, request.id, 'completed');
    return work;
  });
  return { root, dir, git, put, base, start, check, collect, target, complete };
}

function evidence(work, edits) {
  const { targetId } = edits;
  return { work, edits, targetId, requiredTests: ['suite'],
    tests: [{ name: 'suite', source: 'process', count: 1, exit: 0, targetId }],
    reviews: externalReviews({ workId, targetId, head: 'a'.repeat(40), localRef: 'local', cloudRef: 'cloud',
      mappingEvidence: 'matched', ciEvidence: 'passed' }), findingDispositions: [] };
}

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

test('追跡ファイルの外部変換は比較前に保留し、無関係な設定では止めない', t => {
  const { git, put, start, check, collect, target } = fixture(t);
  git('config', '--local', 'filter.sample.clean', 'git stripspace');
  assert.ok(target().history);
  start(parent);
  const ticket = check(parent);
  put('.gitattributes', 'a filter=sample\n');
  put('a', 'base  ');
  assert.throws(() => collect(ticket), /external Git filter/);
  assert.throws(target, /external Git filter/);
  const next = fixture(t);
  next.git('config', '--local', 'filter.sample.process', 'git stripspace');
  next.put('.gitattributes', 'src/* filter=sample\n');
  assert.throws(() => next.start(parent), /external Git filter/);
});

test('親に変換設定がなくても子の外部変換を起動する前に保留する', t => {
  const { root, git, put } = fixture(t);
  git('init', '-q', '--template=', 'child');
  const child = (...args) => git('-C', 'child', ...args);
  put('child/.gitattributes', 'a filter=sample\n');
  put('child/a', 'old');
  child('add', '.gitattributes', 'a');
  child('commit', '-qm', 'initial');
  git('add', 'child');
  git('commit', '-qm', 'gitlink');
  const base = git('rev-parse', 'HEAD');
  assert.throws(() => editSnapshot(root, base), /unsupported Git submodule/);
  child('config', '--local', 'filter.sample.clean', 'echo called > marker && git stripspace');
  put('child/a', 'new');
  assert.throws(() => editSnapshot(root, base), /unsupported Git submodule/);
  assert.equal(existsSync(join(root, 'child', 'marker')), false);
});

test('親の予約、再開、途中追加、レビュー後修正を試行ごとに確認し、受入時も再照合', t => {
  const { dir, root, git, put, start, check, collect, target } = fixture(t);
  start(parent);
  for (const change of [{ id: 'wrong' }, { agent: 'wrong' }, { checkout: 'wrong' }, { role: 'worker' },
    { workId: 'wrong' }, { paths: ['src2'] }, { root: fixture(t).root }])
    assert.throws(() => check({ ...parent, ...change }, change.paths ?? ['a']));
  const ticket = check(parent);
  put('a', 'first');
  assert.deepEqual(check(parent, ['src/new']), ticket);
  put('src/new', 'added');
  assert.throws(() => collect(ticket), /unstaged/);
  git('add', 'a', 'src/new');
  assert.throws(target);
  collect(ticket);
  assert.throws(() => check(parent));
  assert.throws(() => target(['a']), /ownership/);
  const initial = target();
  git('commit', '-qm', 'first');
  assert.throws(() => target(['src'], git('rev-parse', 'HEAD')), /ownership/);
  start(fix);
  const next = check(fix);
  put('a', 'outside');
  git('add', 'a');
  assert.throws(() => collect(next), /ownership/);
  put('a', 'first');
  put('src/new', 'fixed');
  git('add', 'a', 'src/new');
  collect(next);
  const edits = target();
  const work = readLedger(dir);
  assert.deepEqual(finish(evidence(work, edits)).problems, []);
  for (const invalid of [null, initial, { ...edits, history: sha256('other') }]) {
    const input = evidence(work, edits);
    if (invalid) input.edits = invalid;
    else delete input.edits;
    assert.equal(finish(input).findingSummary.outcome, 'blocked');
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
  put('src/new', 'later');
  git('add', 'src/new');
  assert.throws(target, /ownership/);
});

test('途中追加を打ち消す削除も予約と固定範囲が必要。commit 後は別パスを予約できる', t => {
  const { git, put, start, check, collect, target } = fixture(t);
  start(parent);
  const ticket = check(parent);
  put('src/new', 'added');
  git('add', 'src/new');
  collect(ticket);
  git('commit', '-qm', 'add');
  start(fix);
  const next = check(fix);
  git('rm', '-q', 'src/new');
  collect(next);
  assert.throws(() => target(['a']), /ownership/);
  assert.ok(target(['src/new']).history);
  git('commit', '-qm', 'restore');
  const other = { ...fix, id: 'other', progress: sha256('other'), writes: ['a'] };
  start(other);
  collect(check(other));
  assert.ok(target(['a']).history);
});

test('当初と同じ index でも予約前と範囲外の相殺を見逃さない', t => {
  for (const before of [true, false]) {
    const { git, put, start, check, collect, target } = fixture(t);
    const request = { ...parent, writes: ['a'] };
    if (!before) start(request);
    const ticket = before ? null : check(request);
    put('src/new', 'hidden');
    git('add', 'src/new');
    git('commit', '-qm', 'unreserved');
    git('rm', '-q', 'src/new');
    if (before) {
      assert.throws(() => start(parent), /ownership/);
      assert.throws(() => target(['src/new']), /ownership/);
    } else assert.throws(() => collect(ticket), /ownership/);
  }
});

test('必須調査の更新後は依存した試行を再開・固定できない', t => {
  const { start, check, collect, target, complete } = fixture(t);
  complete({ id: 'survey' });
  start({ ...parent, dependsOn: ['survey'] });
  const ticket = check(parent);
  complete({ id: 'update', kind: 'fix', progress: sha256('changed') });
  assert.throws(() => check(parent), /ownership/);
  collect(ticket);
  assert.throws(target, /ownership/);
});

test('調査更新で失効した変更は、元の範囲を現行の依存で確認するまで固定・受入できない', t => {
  const { dir, git, put, start, check, collect, target, complete } = fixture(t);
  const retry = id => ({ id, kind: 'fix', progress: sha256(id) });
  complete({ id: 'survey', task: 'survey' });
  complete({ id: 'plan', task: 'plan', dependsOn: ['survey'] });
  start({ ...parent, dependsOn: ['plan'] });
  const first = check(parent);
  put('a', 'logic\nmessage');
  git('add', 'a');
  collect(first);
  const partial = { ...parent, ...retry('partial'), writes: ['a'] };
  start(partial);
  const second = check(partial);
  put('a', 'logic\nnew message');
  git('add', 'a');
  collect(second);
  const before = target();
  assert.deepEqual(finish(evidence(readLedger(dir), before)).problems, []);
  complete({ ...retry('update'), task: 'survey' });
  complete({ ...parent, ...retry('read'), writes: [] });
  assert.throws(target, /ownership/);
  complete({ ...retry('newplan'), task: 'plan', dependsOn: ['update'] });
  assert.throws(target, /ownership/);
  assert.equal(finish(evidence(readLedger(dir), before)).findingSummary.outcome, 'blocked');
  const logOnly = { ...parent, ...retry('log'), writes: ['a'], dependsOn: ['newplan'] };
  start(logOnly);
  const ticket = check(logOnly);
  put('a', 'logic\nlatest message');
  git('add', 'a');
  assert.throws(() => collect(ticket, 'completed', ''), /recheck/);
  collect(ticket);
  assert.throws(target, /ownership/);
  assert.equal(finish(evidence(readLedger(dir), before)).findingSummary.outcome, 'blocked');
  assert.throws(() => resumeLedger(dir, workId, work => {
    work.attempts.at(-1).changes.recheck = sha256('late');
    return work;
  }), /history/);
  const empty = { ...parent, ...retry('empty'), writes: ['a'], dependsOn: ['newplan'] };
  start(empty);
  collect(check(empty));
  assert.throws(target, /ownership/);
  function confirm(id, writes, dependsOn) {
    const request = { ...parent, ...retry(id), writes, dependsOn };
    start(request);
    collect(check(request), 'completed', sha256(JSON.stringify({ id, writes, dependsOn, result: 'verified' })));
  }
  confirm('different', ['src'], ['newplan']);
  assert.throws(target, /ownership/);
  confirm('unrelated', ['a'], ['update']);
  assert.throws(target, /ownership/);
  complete({ id: 'extra', task: 'extra' });
  confirm('reviewed', ['a'], ['newplan', 'extra']);
  confirm('later', ['src'], []);
  const reviewed = target();
  assert.deepEqual(finish(evidence(readLedger(dir), reviewed)).problems, []);
  complete({ ...retry('extra2'), task: 'extra' });
  assert.throws(target, /ownership/);
  assert.equal(finish(evidence(readLedger(dir), reviewed)).findingSummary.outcome, 'blocked');
  confirm('one', ['a'], ['extra2']);
  assert.throws(target, /ownership/);
  confirm('both', ['a'], ['newplan', 'extra2']);
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);
});

test('一つの編集で使った必須入力の組は同じ再確認で揃える', t => {
  const { dir, put, git, start, check, collect, target, complete } = fixture(t);
  const retry = id => ({ id, kind: 'fix', progress: sha256(id) });
  complete({ id: 'unit', task: 'unit' });
  complete({ id: 'limit', task: 'limit' });
  start({ ...parent, dependsOn: ['unit', 'limit'] });
  const ticket = check(parent);
  put('a', 'amount');
  git('add', 'a');
  collect(ticket);
  const original = target();
  function confirm(id, ...dependsOn) {
    const request = { ...parent, ...retry(id), dependsOn };
    start(request);
    collect(check(request), 'completed', sha256('checked ' + id));
  }
  complete({ ...retry('unit2'), task: 'unit' });
  confirm('partial', 'unit2');
  assert.throws(target, /ownership/);
  confirm('full', 'unit2', 'limit');
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);
  complete({ ...retry('limit2'), task: 'limit' });
  confirm('one', 'unit2');
  confirm('two', 'limit2');
  assert.throws(target, /ownership/);
  assert.equal(finish(evidence(readLedger(dir), original)).findingSummary.outcome, 'blocked');
  confirm('both', 'unit2', 'limit2');
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);
});

test('依存元の後継には同名別役だけでなく明示した引取が必要', t => {
  const { dir, put, git, start, check, collect, target } = fixture(t);
  const source = { ...parent, role: 'worker', agent: 'dev', task: 'input', writes: ['src'] };
  const retry = id => ({ id, kind: 'fix', progress: sha256(id) });
  function run(request, path, state, recheck) {
    start(request);
    const ticket = check(request);
    if (path) {
      put(path, request.id);
      git('add', path);
    }
    collect(ticket, state, recheck);
  }
  const input = { ...parent, task: 'input', writes: ['src'], id: 'unrelated' };
  const use = { ...parent, writes: ['a'], id: 'use' };
  run(source, 'src/b');
  run({ ...use, dependsOn: [source.id] }, 'a');
  run({ ...source, ...retry('revise') }, 'src/b');
  run(input);
  run({ ...use, ...retry('wrong'), dependsOn: [input.id] }, null, 'completed', sha256('wrong input'));
  assert.throws(target, /ownership/);
  run({ ...source, ...retry('stop') }, 'src/b', 'stopped');
  run({ ...input, ...retry('take'), takeover: 'stop' });
  assert.throws(target, /ownership/);
  run({ ...use, ...retry('check'), dependsOn: ['take'] }, null, 'completed', sha256('verified takeover'));
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);
});

for (const source of ['worker', 'parent']) test(`引取で入力元 ${source} と利用側が合流したら最新の試行で再確認する`, t => {
  const { dir, put, git, start, check, collect, target } = fixture(t);
  const worker = { ...parent, role: 'worker', agent: 'dev' };
  function edit(request, name, state) {
    start(request);
    const ticket = check(request);
    put(name, request.id);
    git('add', name);
    collect(ticket, state);
  }
  const [input, user] = source === 'worker' ? [worker, parent] : [parent, worker];
  edit({ ...input, writes: ['src'] }, 'src/b');
  edit({ ...user, id: 'use', writes: ['a'], dependsOn: [input.id] }, 'a');
  const stop = { ...worker, writes: ['src'], kind: 'fix', id: 'stop', progress: sha256('update') };
  edit(stop, 'src/b', 'stopped');
  const take = { ...fix, takeover: stop.id };
  start(take);
  collect(check(take), 'completed', sha256('input only'));
  assert.throws(target, /ownership/);
  const retry = id => ({ ...fix, id, progress: sha256(id), writes: ['a'] });
  assert.throws(() => start({ ...retry('self'), dependsOn: [take.id] }), /dependency/);
  const review = retry('review');
  start(review);
  collect(check(review), 'completed', sha256('verified a with updated input'));
  const edits = target();
  assert.deepEqual(finish(evidence(readLedger(dir), edits)).problems, []);
  const later = retry('later');
  start(later);
  collect(check(later));
  assert.throws(target, /ownership/);
  assert.equal(finish(evidence(readLedger(dir), edits)).findingSummary.outcome, 'blocked');
});

test('当初から無変更なら調査更新後に読み取りだけで再確認できる', t => {
  const { dir, start, check, collect, target, complete } = fixture(t);
  complete({ id: 'survey' });
  start({ ...parent, dependsOn: ['survey'] });
  collect(check(parent));
  complete({ id: 'update', kind: 'fix', progress: sha256('update') });
  complete({ ...fix, writes: [] });
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);
});

test('委任先の回収と停止後の引取。成果物は別 task で編集予約を使わない', t => {
  const { root, dir, put, git, start, check, collect, target } = fixture(t);
  const worker = { ...parent, agent: 'dev', role: 'worker' };
  const take = { ...fix, takeover: worker.id };
  start(worker);
  const ticket = check(worker);
  assert.throws(() => start(take), /takeover/);
  for (const change of [{ writes: ['b'] }, { checkout: 'two', writes: ['src/b'] }])
    assert.throws(() => start({ ...parent, id: 'another', ...change }), /one writer|overlapping/);
  put('src/new', 'partial');
  git('add', 'src/new');
  collect(ticket, 'stopped');
  assert.throws(target);
  assert.throws(() => start({ ...take, writes: ['a'] }), /ownership/);
  assert.throws(() => resumeLedger(dir, workId, w => {
    reserve(w, { ...worker, id: 'retry', writes: [], kind: 'fix', progress: sha256('retry') });
    return w;
  }), /ownership/);
  start(take);
  const next = check(take);
  resumeLedger(dir, workId, w => {
    reserve(w, { id: 'report', task: 'publish', role: 'parent', agent: 'lead', artifactWorktree: root });
    settle(w, 'report', 'completed');
    return w;
  });
  put('src/new', 'recovered');
  git('add', 'src/new');
  collect(next);
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);
});

test('引取先が無変更で再停止しても、残った変更の引取を省けない', t => {
  const { dir, put, git, start, check, collect, target, complete } = fixture(t);
  complete({ id: 'survey' });
  const worker = { ...parent, role: 'worker', agent: 'dev', dependsOn: ['survey'] };
  start(worker);
  const ticket = check(worker);
  put('src/b', 'pending\nmessage');
  git('add', 'src/b');
  collect(ticket, 'stopped');
  const take = { ...fix, takeover: worker.id };
  start(take);
  const handoff = check(take);
  put('src/b', 'pending\nnew message');
  git('add', 'src/b');
  collect(handoff, 'stopped');
  const retry = { ...fix, id: 'again', progress: sha256('again') };
  assert.throws(() => resumeLedger(dir, workId, w => {
    reserve(w, { ...retry, writes: [] });
    return w;
  }), /ownership/);
  assert.throws(() => start({ ...retry, writes: ['a'] }), /ownership/);
  start(retry);
  collect(check(retry));
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);
  complete({ id: 'new', kind: 'fix', progress: sha256('new') });
  assert.throws(target, /ownership/);
  const confirm = { ...fix, id: 'confirm', progress: sha256('confirm'), dependsOn: ['new'] };
  start(confirm);
  collect(check(confirm), 'completed', sha256('verified after takeover'));
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);
});

test('初めから変更のない停止には編集の引取を求めない', t => {
  const { dir, start, check, collect, target } = fixture(t);
  start(parent);
  collect(check(parent), 'stopped');
  resumeLedger(dir, workId, w => {
    reserve(w, { ...fix, writes: [] });
    settle(w, fix.id, 'completed');
    return w;
  });
  assert.deepEqual(finish(evidence(readLedger(dir), target())).problems, []);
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

test('Git の大小だけの改名は両側を明示する。別綴りの許可に拡張しない', t => {
  const { git, start, check, collect, target } = fixture(t);
  const request = { ...parent, writes: ['a', 'A'] };
  start(request);
  const ticket = check(request);
  git('mv', 'a', 'A');
  collect(ticket);
  assert.ok(target(['a', 'A']).history);
  const single = { ...fix, writes: ['src/b'] };
  start(single);
  assert.throws(() => check(single, ['src/B']), /ownership/);
  const next = check(single);
  git('mv', 'src/b', 'src/B');
  assert.throws(() => collect(next), /ownership/);
});

test('ファイルを同名のディレクトリに置換したら削除の commit 後は子だけで固定できる', t => {
  const { root, git, start, check, collect, target } = fixture(t);
  start(parent);
  const ticket = check(parent, ['a', 'a/child']);
  git('rm', 'a');
  mkdirSync(join(root, 'a'));
  writeFileSync(join(root, 'a/child'), 'new');
  git('add', 'a/child');
  collect(ticket);
  assert.throws(() => target(['a/child']), /ownership/);
  assert.ok(target(['a']).history);
  git('commit', '-qm', 'replace');
  assert.ok(target(['a/child']).history);
  assert.throws(() => target(['src']), /ownership/);
});

test('基準更新と改名。旧名の削除を commit 後も追い、更新済みの基準と照合', t => {
  const editRef = 'refs/remotes/origin/main';
  const { root, git, put, start, check, collect, target } = fixture(t, { editRef });
  const origin = ledgerDirectory(t, 'upstream-');
  git('clone', '-q', '--no-hardlinks', root, origin);
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(origin, 'upstream'), 'next');
  writeFileSync(join(origin, 'src/b'), 'upstream');
  git('-C', origin, 'add', 'upstream', 'src/b');
  git('-C', origin, 'commit', '-qm', 'next');
  git('fetch', '-q', 'origin', 'main');
  const base = git('rev-parse', editRef);
  const sync = { ...parent, id: 'sync', task: 'merge', writes: ['upstream', 'src/b'] };
  start(sync);
  const first = check(sync);
  git('merge', '-q', '--ff-only', base);
  collect(first);
  assert.equal(target(['upstream', 'src'], base).base, base);
  start(parent);
  const ticket = check(parent);
  put('src/b', 'text');
  renameSync(join(root, 'a'), join(root, 'src/moved'));
  git('add', '-A');
  collect(ticket);
  assert.throws(() => target(['src', 'upstream'], base), /ownership/);
  git('commit', '-qm', 'rename');
  assert.throws(() => target(['upstream', 'src/moved'], base), /ownership/);
  assert.throws(() => target(['src'], base), /ownership/);
  assert.throws(() => target(['upstream', 'src'], git('rev-parse', 'HEAD')), /ownership/);
  assert.equal(target(['upstream', 'src'], base).base, base);
});
