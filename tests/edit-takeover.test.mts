import test from 'node:test';
import assert from 'node:assert/strict';
import { finish, reserve, resumeLedger, settle } from '../scripts/lib/work.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { attemptAt, evidence, fix, fixture, parent, readWork, workId, type Writer } from './helpers/edit-fixture.mts';

test('委任先の回収と停止後の引取。成果物は別 task で編集予約を使わない', t => {
  const { root, dir, put, git, start, check, collect, target } = fixture(t);
  const worker = { ...parent, agent: 'dev', role: 'worker' } satisfies Writer;
  const take = { ...fix, takeover: worker.id };
  start(worker);
  const ticket = check(worker);
  assert.throws(() => start(take), /takeover/);
  assert.throws(() => start({ ...parent, id: 'another', writes: ['b'] }), /one writer/);
  assert.throws(() => start({ ...parent, id: 'another', checkout: 'two', writes: ['src/b'] }), /overlapping/);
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
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
});

test('引取担当が一部を変更して再停止したら、古い依存も再確認する', t => {
  const { dir, put, git, start, check, collect, target, completeSurvey } = fixture(t);
  completeSurvey({ id: 'survey' });
  const worker = { ...parent, role: 'worker', agent: 'dev', dependsOn: ['survey'] } satisfies Writer;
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
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
  completeSurvey({ id: 'new', kind: 'fix', progress: sha256('new') });
  assert.throws(target, /ownership/);
  const confirm = { ...fix, id: 'confirm', progress: sha256('confirm'), dependsOn: ['new'] };
  start(confirm);
  collect(check(confirm), 'completed', sha256('verified after takeover'));
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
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
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
});

test('引取先が編集せず再停止した場合も、元の担当の変更を次の担当に渡す', t => {
  const { dir, put, git, start, check, collect, target } = fixture(t);
  const worker = { ...parent, role: 'worker', agent: 'dev', writes: ['src/b'] } satisfies Writer;
  start(worker);
  const ticket = check(worker);
  put('src/b', 'pending');
  git('add', 'src/b');
  collect(ticket, 'stopped');

  const takeover = { ...fix, takeover: worker.id, writes: ['src/b'] };
  start(takeover);
  collect(check(takeover), 'stopped');
  assert.equal(attemptAt(readWork(dir), 1).state, 'stopped');
  assert.throws(target, /ownership/);

  const next = { ...fix, id: 'again', progress: sha256('check stopped handoff') };
  assert.throws(() => resumeLedger(dir, workId, work => {
    reserve(work, { ...next, writes: [] });
    return work;
  }), /ownership/);
  assert.throws(() => start({ ...next, writes: ['a'] }), /ownership/);
  const recovered = { ...next, writes: ['src/b'] };
  start(recovered);
  collect(check(recovered));
  assert.deepEqual(finish(evidence(readWork(dir), target())).problems, []);
});
