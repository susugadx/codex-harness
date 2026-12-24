import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { newWork, readLedger, reserve, settle, updateLedger } from '../scripts/lib/work.mjs';
import type { LedgerFields, Reservation } from '../scripts/lib/work.mjs';
import { attemptAt, readWork } from './helpers/edit-fixture.mts';
import { sha256 } from '../scripts/lib/target.mjs';

const writer = { role: 'worker', agent: 'dev', checkout: 'code', writes: ['Src', 'Test'] } satisfies Omit<Reservation, 'id'>;
const retry = { ...writer, id: 'retry', kind: 'infra-retry', progress: sha256('recovered'),
  dependsOn: ['plan', 'spec'] } satisfies Reservation;

function beforeRetry() {
  const work = newWork('job', { reviewMode: 'two-source', infraRetries: 1 });
  for (const id of retry.dependsOn) {
    reserve(work, { id, role: 'explorer', agent: 'reader', task: id, dependsOn: [], writes: [] });
    settle(work, id, 'completed');
  }
  reserve(work, { ...writer, id: 'first', dependsOn: retry.dependsOn });
  settle(work, 'first', 'failed');
  reserve(work, { id: 'docs', role: 'parent', agent: 'lead', writes: ['docs'] });
  return work;
}

for (const field of ['dependsOn', 'writes'] as const) {
  const [a, b] = retry[field];
  const dependency = field === 'dependsOn';
  const invalid = dependency ? /dependency not completed/ : /invalid repository-relative path/;
  for (const [label, values, error = /missing reservation entry/] of [
    ['全て空き', Array<string>(1)],
    ['先頭の空き', [, a, b]],
    ['途中の空き', [a, , b]],
    ['末尾の空き', [a, b, ,]],
    ['明示 undefined', [a, undefined, b], invalid],
    ['未完了の依存または不正なパス', [a, dependency ? 'docs' : '../other', b], invalid],
  ] satisfies [string, (string | undefined)[], RegExp?][]) {
    test(`予約の ${field} で${label}を拒否し、最後の枠に同じ試行を登録できる`, t => {
      const dir = mkdtempSync(path.join(tmpdir(), 'reservation-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      updateLedger(dir, beforeRetry);
      const bytes = () => readFileSync(path.join(dir, 'work.json'));
      const saved = bytes();
      const before = readLedger(dir);
      let attempted: LedgerFields | undefined;
      assert.throws(() => updateLedger(dir, work => {
        assert.ok(work);
        attempted = work;
        reserve(work, { ...retry, [field]: values });
        return work;
      }), error);
      assert.deepEqual(attempted, before);
      assert.deepEqual(bytes(), saved);
      assert.deepEqual(readLedger(dir), before);

      updateLedger(dir, work => {
        assert.ok(work);
        assert.throws(() => reserve(work, { ...retry, writes: ['Docs/file'] }), /overlapping ownership/);
        reserve(work, retry);
        return work;
      });
      const work = readWork(dir);
      const last = attemptAt(work, -1);
      assert.equal(last.id, retry.id);
      assert.deepEqual(last.dependsOn, ['plan', 'spec']);
      assert.deepEqual(last.writes, ['src', 'test']);
      settle(work, 'docs', 'completed');
      assert.throws(() => reserve(work, { id: 'another', agent: 'other', role: 'parent',
        task: 'another', writes: ['TEST/file'] }), /overlapping ownership/);
    });
  }
}
