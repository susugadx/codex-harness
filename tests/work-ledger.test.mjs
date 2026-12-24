import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerDirectory } from './helpers/ledger-directory.mts';
import { createLedger, newWork, readLedger, reserve, resumeLedger, settle, updateLedger } from '../scripts/lib/work.mjs';

const options = { reviewMode: 'two-source', minutes: 1 };
const writer = { id: 'edit', role: 'parent', agent: 'lead', checkout: 'one', writes: ['src'] };

function preserved(dir, operation, error) {
  const bytes = () => readFileSync(join(dir, 'work.json'));
  const before = bytes();
  const work = readLedger(dir);
  assert.throws(operation, error);
  assert.deepEqual(bytes(), before);
  assert.deepEqual(readLedger(dir), work);
}

test('初回のみ作成し、存在しない仕事や別仕事の再開では変更処理を呼ばない', t => {
  const dir = ledgerDirectory(t, 'ledger-start-');
  let called = false;
  const change = work => { called = true; return work; };
  assert.throws(() => resumeLedger(dir, 'job', change), /expected work/);
  assert.equal(readLedger(dir), null);
  const created = createLedger(dir, 'job', options, 0);
  assert.deepEqual(readLedger(dir), created);
  preserved(dir, () => createLedger(dir, 'job', options, 0), /already exists/);
  preserved(dir, () => resumeLedger(dir, 'other', change), /expected work/);
  assert.equal(called, false);
});

test('別仕事・再初期化・古い写し・同じ参照の改変から回収結果と後続の予約を守る', t => {
  const dir = ledgerDirectory(t, 'ledger-history-');
  createLedger(dir, 'job', options, 0);
  resumeLedger(dir, 'job', work => {
    reserve(work, writer, 1);
    return work;
  });
  const stale = readLedger(dir);
  resumeLedger(dir, 'job', work => {
    settle(work, 'edit', 'completed', 2);
    return work;
  });
  preserved(dir, () => updateLedger(dir, () => stale), /history/);
  const completed = readLedger(dir);
  updateLedger(dir, work => {
    const copy = structuredClone(work);
    reserve(copy, { id: 'check', agent: 'reader', role: 'explorer', dependsOn: ['edit'] }, 3);
    return copy;
  });
  for (const change of [
    () => newWork('other', options, 0),
    () => newWork('job', options, 0),
    () => completed,
    work => { work.workId = 'other'; return work; },
    work => { work.start++; return work; },
    work => { work.attempts.shift(); return work; },
    work => { work.attempts.reverse(); return work; },
    work => { work.attempts[0].agent = 'other'; return work; },
    work => { work.attempts[0].ended++; return work; },
    work => { work.attempts[1].dependsOn = []; return work; },
    work => { work.attempts.push(work.attempts[0]); return work; },
    work => { work.toJSON = () => completed; return work; },
  ]) preserved(dir, () => updateLedger(dir, change), /continuation|history|already used/);
  const saved = readLedger(dir);
  assert.deepEqual(saved.attempts[0], completed.attempts[0]);
  assert.equal(saved.attempts[1].state, 'running');
});

test('中断とロック競合の後も旧方式の予約を一度だけ回収し、期限超過は停止にする', t => {
  const dir = ledgerDirectory(t, 'ledger-resume-');
  const legacy = { ...newWork('old', { minutes: 1 }, 0) };
  delete legacy.reviewMode;
  reserve(legacy, writer, 1);
  updateLedger(dir, () => legacy);
  const [running] = readLedger(dir).attempts;
  const resume = change => resumeLedger(dir, 'old', change);
  preserved(dir, () => resume(work => {
    settle(work, 'edit', 'completed', 2);
    throw new Error('interrupted');
  }), /interrupted/);
  preserved(dir, () => resume(() => resume(work => work)), { code: 'EEXIST' });
  preserved(dir, () => resume(work => {
    Object.assign(work.attempts[0], { state: 'completed', ended: 60001 });
    return work;
  }), /history/);
  resume(work => {
    settle(work, 'edit', 'completed', 60001);
    return work;
  });
  const saved = readLedger(dir);
  assert.equal(Object.hasOwn(saved, 'reviewMode'), false);
  assert.deepEqual(saved.attempts, [{ ...running, state: 'stopped', ended: 60001 }]);
  preserved(dir, () => resume(work => {
    settle(work, 'edit', 'completed', 60002);
    return work;
  }), /settled/);
});

test('予約引数の省略は役名で保存し、保存時に消えた作業名は補完しない', t => {
  const dir = ledgerDirectory(t, 'trial-task-');
  createLedger(dir, 'job', options, 0);
  const save = omit => resumeLedger(dir, 'job', work => {
    reserve(work, writer, 1);
    if (omit) delete work.attempts[0].task;
    return work;
  });
  preserved(dir, () => save(true), /task/);
  save(false);
  assert.equal(readLedger(dir).attempts[0].task, writer.role);
});
