import test from 'node:test';
import assert from 'node:assert/strict';
import { finish, resumeLedger } from '../scripts/lib/work.mjs';
import { ledgerRecord, type TerminalState } from '../scripts/lib/work-trials.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { attemptAt, evidence, fix, fixture, parent, readWork, workId, type Writer } from './helpers/edit-fixture.mts';

const retry = (id: string) => ({ id, kind: 'fix' as const, progress: sha256(id) });

test('必須調査の更新後は依存した試行を再開・固定できない', t => {
  const { start, check, collect, target, completeSurvey } = fixture(t);
  completeSurvey({ id: 'survey' });
  start({ ...parent, dependsOn: ['survey'] });
  const ticket = check(parent);
  completeSurvey({ id: 'update', kind: 'fix', progress: sha256('changed') });
  assert.throws(() => check(parent), /ownership/);
  collect(ticket);
  assert.throws(target, /ownership/);
});

test('調査更新で失効した変更は、元の範囲を現行の依存で確認するまで固定・受入できない', t => {
  const { dir, git, put, start, check, collect, target, completeSurvey, completeTrial } = fixture(t);
  completeSurvey({ id: 'survey', task: 'survey' });
  completeSurvey({ id: 'plan', task: 'plan', dependsOn: ['survey'] });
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
  assert.deepEqual(finish(evidence(readWork(dir), before)).problems, []);
  completeSurvey({ ...retry('update'), task: 'survey' });
  completeTrial({ ...parent, ...retry('read'), writes: [] });
  assert.throws(target, /ownership/);
  completeSurvey({ ...retry('newplan'), task: 'plan', dependsOn: ['update'] });
  assert.throws(target, /ownership/);
  const invalidated = finish(evidence(readWork(dir), before));
  assert.equal(invalidated.findingSummary?.outcome, 'blocked');
  assert.ok(invalidated.problems.includes('編集予約と固定対象の照合不足'));
  const logOnly = { ...parent, ...retry('log'), writes: ['a'], dependsOn: ['newplan'] };
  start(logOnly);
  const ticket = check(logOnly);
  put('a', 'logic\nlatest message');
  git('add', 'a');
  assert.throws(() => collect(ticket, 'completed', ''), /recheck/);
  collect(ticket);
  assert.throws(target, /ownership/);
  const withoutRecheck = finish(evidence(readWork(dir), before));
  assert.equal(withoutRecheck.findingSummary?.outcome, 'blocked');
  assert.ok(withoutRecheck.problems.includes('編集予約と固定対象の照合不足'));
  assert.throws(() => resumeLedger(dir, workId, work => {
    const { changes } = attemptAt(work, -1);
    assert.ok(ledgerRecord(changes));
    changes.recheck = sha256('late');
    return work;
  }), /history/);
  const empty = { ...parent, ...retry('empty'), writes: ['a'], dependsOn: ['newplan'] };
  start(empty);
  collect(check(empty));
  assert.throws(target, /ownership/);
  function confirm(id: string, writes: string[], dependsOn: string[]) {
    const request = { ...parent, ...retry(id), writes, dependsOn };
    start(request);
    collect(check(request), 'completed', sha256(JSON.stringify({ id, writes, dependsOn, result: 'verified' })));
  }
  confirm('different', ['src'], ['newplan']);
  assert.throws(target, /ownership/);
  confirm('unrelated', ['a'], ['update']);
  assert.throws(target, /ownership/);
  completeSurvey({ id: 'extra', task: 'extra' });
  confirm('reviewed', ['a'], ['newplan', 'extra']);
  confirm('later', ['src'], []);
  const reviewed = target();
  assert.deepEqual(finish(evidence(readWork(dir), reviewed)).problems, []);
  completeSurvey({ ...retry('extra2'), task: 'extra' });
  assert.throws(target, /ownership/);
  assert.equal(finish(evidence(readWork(dir), reviewed)).findingSummary?.outcome, 'blocked');
  confirm('one', ['a'], ['extra2']);
  assert.throws(target, /ownership/);
  confirm('both', ['a'], ['newplan', 'extra2']);
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
});

test('再確認後に間接入力だけが更新されると、別パス回収後の固定・受入が失効する', t => {
  const { dir, git, put, start, check, collect, target, completeSurvey } = fixture(t);
  completeSurvey({ id: 'source', task: 'survey' });
  completeSurvey({ id: 'plan', task: 'plan', dependsOn: ['source'] });
  start({ ...parent, dependsOn: ['plan'], writes: ['a'] });
  const original = check(parent, ['a']);
  put('a', 'calculation');
  git('add', 'a');
  collect(original);

  const recheck = (id: string, writes: string[], dependsOn: string[]) => {
    const request = { ...parent, ...retry(id), writes, dependsOn };
    start(request);
    collect(check(request), 'completed', sha256('verified ' + id));
  };
  recheck('confirmed', ['a'], ['plan']);
  recheck('unrelated-later', ['src'], []);
  const verified = target(['a']);
  assert.deepEqual(finish(evidence(readWork(dir), verified)).problems, []);

  completeSurvey({ ...retry('source2'), task: 'survey' });
  assert.throws(() => target(['a']), /ownership/);
  assert.ok(finish(evidence(readWork(dir), verified)).problems.includes('編集予約と固定対象の照合不足'));

  completeSurvey({ ...retry('plan2'), task: 'plan', dependsOn: ['source2'] });
  assert.throws(() => target(['a']), /ownership/);
  recheck('confirmed-again', ['a'], ['plan2']);
  assert.deepEqual(finish(evidence(readWork(dir), target(['a']))).problems, []);
});

test('一つの編集で使った必須入力の組は同じ再確認で揃える', t => {
  const { dir, put, git, start, check, collect, target, completeSurvey } = fixture(t);
  completeSurvey({ id: 'unit', task: 'unit' });
  completeSurvey({ id: 'limit', task: 'limit' });
  start({ ...parent, dependsOn: ['unit', 'limit'] });
  const ticket = check(parent);
  put('a', 'amount');
  git('add', 'a');
  collect(ticket);
  const original = target();
  function confirm(id: string, ...dependsOn: string[]) {
    const request = { ...parent, ...retry(id), dependsOn };
    start(request);
    collect(check(request), 'completed', sha256('checked ' + id));
  }
  completeSurvey({ ...retry('unit2'), task: 'unit' });
  confirm('partial', 'unit2');
  assert.throws(target, /ownership/);
  confirm('full', 'unit2', 'limit');
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
  completeSurvey({ ...retry('limit2'), task: 'limit' });
  confirm('one', 'unit2');
  confirm('two', 'limit2');
  assert.throws(target, /ownership/);
  assert.equal(finish(evidence(readWork(dir), original)).findingSummary?.outcome, 'blocked');
  confirm('both', 'unit2', 'limit2');
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
});

test('依存元の後継には同名別役だけでなく明示した引取が必要', t => {
  const { dir, put, git, start, check, collect, target } = fixture(t);
  const source = { ...parent, role: 'worker', agent: 'dev', task: 'input', writes: ['src'] } satisfies Writer;
  function run(request: Writer, path?: string | null, state?: TerminalState, recheck?: string) {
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
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
});

for (const source of ['worker', 'parent']) test(`引取で入力元 ${source} と利用側が合流したら最新の試行で再確認する`, t => {
  const { dir, put, git, start, check, collect, target } = fixture(t);
  const worker = { ...parent, role: 'worker', agent: 'dev' } satisfies Writer;
  function edit(request: Writer, name: string, state?: TerminalState) {
    start(request);
    const ticket = check(request);
    put(name, request.id);
    git('add', name);
    collect(ticket, state);
  }
  const [input, user] = source === 'worker' ? [worker, parent] : [parent, worker];
  edit({ ...input, writes: ['src'] }, 'src/b');
  edit({ ...user, id: 'use', writes: ['a'], dependsOn: [input.id] }, 'a');
  const stop = { ...worker, writes: ['src'], kind: 'fix', id: 'stop', progress: sha256('update') } satisfies Writer;
  edit(stop, 'src/b', 'stopped');
  const take = { ...fix, takeover: stop.id };
  start(take);
  collect(check(take), 'completed', sha256('input only'));
  assert.throws(target, /ownership/);
  const retryUse = (id: string) => ({ ...fix, ...retry(id), writes: ['a'] });
  assert.throws(() => start({ ...retryUse('self'), dependsOn: [take.id] }), /dependency/);
  const review = retryUse('review');
  start(review);
  collect(check(review), 'completed', sha256('verified a with updated input'));
  const edits = target();
  assert.deepEqual(finish(evidence(readWork(dir), edits)).problems, []);
  const later = retryUse('later');
  start(later);
  collect(check(later));
  assert.throws(target, /ownership/);
  assert.equal(finish(evidence(readWork(dir), edits)).findingSummary?.outcome, 'blocked');
});

test('当初から無変更なら調査更新後に読み取りだけで再確認できる', t => {
  const { dir, start, check, collect, target, completeSurvey, completeTrial } = fixture(t);
  completeSurvey({ id: 'survey' });
  start({ ...parent, dependsOn: ['survey'] });
  collect(check(parent));
  completeSurvey({ id: 'update', kind: 'fix', progress: sha256('update') });
  completeTrial({ ...fix, writes: [] });
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
});
