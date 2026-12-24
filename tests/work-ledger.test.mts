import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerDirectory } from './helpers/ledger-directory.mts';
import { createLedger, newWork, readLedger, reserve, resumeLedger, settle, updateLedger } from '../scripts/lib/work.mjs';
import type { LedgerFields, Reservation } from '../scripts/lib/work.mjs';
import { namedTrials, type SavedTrial } from '../scripts/lib/work-trials.mjs';
import { attemptAt, readWork } from './helpers/edit-fixture.mts';

const options = { reviewMode: 'two-source', minutes: 1 } as const;
const writer = { id: 'edit', role: 'parent', agent: 'lead', checkout: 'one', writes: ['src'] } satisfies Reservation;

type History = LedgerFields & { start: number; attempts: SavedTrial[] };

function assertHistory(work: LedgerFields | null): asserts work is History {
  assert.ok(work && typeof work.start === 'number');
  namedTrials(work.attempts);
}

function preserved(dir: string, operation: () => unknown, error: RegExp | { code: string }) {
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
  const change = (work: LedgerFields) => { called = true; return work; };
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
  const stale = readWork(dir);
  resumeLedger(dir, 'job', work => {
    settle(work, 'edit', 'completed', 2);
    return work;
  });
  preserved(dir, () => updateLedger(dir, () => stale), /history/);
  const completed = readWork(dir);
  updateLedger(dir, work => {
    assert.ok(work);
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
    work => {
      const attempt = work.attempts[0];
      assert.ok(typeof attempt.ended === 'number');
      attempt.ended++;
      return work;
    },
    work => { work.attempts[1].dependsOn = []; return work; },
    work => { work.attempts.push(work.attempts[0]); return work; },
    work => Object.assign(work, { toJSON: () => completed }),
  ] satisfies ((work: History) => LedgerFields)[]) preserved(dir, () => updateLedger(dir, work => {
    assertHistory(work);
    return change(work);
  }), /continuation|history|already used/);
  const saved = readWork(dir);
  assert.deepEqual(attemptAt(saved, 0), attemptAt(completed, 0));
  assert.equal(attemptAt(saved, 1).state, 'running');
});

test('中断とロック競合の後も旧方式の予約を一度だけ回収し、期限超過は停止にする', t => {
  const dir = ledgerDirectory(t, 'ledger-resume-');
  const { reviewMode, ...legacy } = newWork('old', { minutes: 1 }, 0);
  reserve(legacy, writer, 1);
  updateLedger(dir, () => legacy);
  const running = attemptAt(readWork(dir), 0);
  const resume = (change: (work: LedgerFields) => LedgerFields) => resumeLedger(dir, 'old', change);
  preserved(dir, () => resume(work => {
    settle(work, 'edit', 'completed', 2);
    throw new Error('interrupted');
  }), /interrupted/);
  preserved(dir, () => resume(() => resume(work => work)), { code: 'EEXIST' });
  preserved(dir, () => resume(work => {
    Object.assign(attemptAt(work, 0), { state: 'completed', ended: 60001 });
    return work;
  }), /history/);
  resume(work => {
    settle(work, 'edit', 'completed', 60001);
    return work;
  });
  const saved = readWork(dir);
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
  const save = (omit: boolean) => resumeLedger(dir, 'job', work => {
    reserve(work, writer, 1);
    if (omit) {
      const first: { task?: string } = attemptAt(work, 0);
      delete first.task;
    }
    return work;
  });
  preserved(dir, () => save(true), /task/);
  save(false);
  assert.equal(attemptAt(readWork(dir), 0).task, writer.role);
});
