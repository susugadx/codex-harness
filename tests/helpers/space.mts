import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { ledgerRecord, list, type CheckRole, type ReviewMode } from '../../scripts/lib/work-trials.mjs';
import { join } from 'node:path';
import { lstatSync, mkdirSync } from 'node:fs';
import { ledgerDirectory } from './ledger-directory.mts';
import { createLedger, readLedger, reserve, resumeLedger, settle } from '../../scripts/lib/work.mjs';
import { spaceCommand } from '../../scripts/lib/space.mjs';
import { completedRole, externalReviews, type CompletedRole } from './review-input.mts';

export const GiB = 1024 ** 3;

interface Options {
  root: string;
  measure: (drive?: unknown, withMemory?: boolean) => { volume: string; freeBytes: number | null; memory?: unknown };
}
interface Lease {
  drive: string; generation: string; attempt?: string;
  observation?: { observed: number; freeBytes: number };
}
interface StartOptions {
  drive?: string; system?: 'windows' | 'wsl'; attempt?: string; memoryBytes?: number;
  observation?: Lease['observation'];
}

// CLI の応答や保存済みの実測は、試験で使う箇所まで読み取り時に確認する。
export function fields(value: unknown) {
  assert.ok(ledgerRecord(value));
  return value;
}
export function text(value: unknown) {
  assert.ok(typeof value === 'string');
  return value;
}
export function entry(value: unknown, index = 0) {
  assert.ok(list(value));
  return fields(value.at(index));
}
export function response(stdout: string) {
  const parsed: unknown = JSON.parse(stdout);
  return fields(parsed);
}
export function check(options: Options) {
  const result = spaceCommand(options, 'check', null, { drive: 'C', system: 'windows' });
  assert.ok('windows' in result && 'active' in result);
  return result;
}

export function setup(t: TestContext, reviewMode: ReviewMode = 'two-source') {
  const home = ledgerDirectory(t, 'space-');
  const parent = join(home, 'AppData', 'Local');
  mkdirSync(parent, { recursive: true });
  const root = join(parent, 'codex-harness-space-v1');
  const volume = String(lstatSync(parent, { bigint: true }).dev);
  const options: Options = { root, measure: () => ({ volume, freeBytes: 26 * GiB }) };
  spaceCommand(options, 'init');
  function job(workId: string, name = workId) {
    const dir = join(parent, name);
    createLedger(dir, workId, { reviewMode }, 1);
    resumeLedger(dir, workId, work => {
      reserve(work, { role: 'parent', agent: 'lead', id: 'build' }, 2);
      return work;
    });
    const key = { workId, attempt: 'build' };
    const call = (operation: string, args: object = {}) => spaceCommand(options, operation, dir, { ...key, ...args });
    const status = (args?: { attempt: string }) => {
      const result = call('status', args);
      assert.ok('reservations' in result && result.reservations);
      return result;
    };
    const requestStart = (bytes: number, args: StartOptions = {}) =>
      call('start', { drive: 'C', system: 'windows', bytes, ...args });
    const start = (bytes: number, args?: StartOptions) => {
      const result = requestStart(bytes, args);
      assert.ok('windows' in result);
      return result;
    };
    const started = (bytes: number, args?: StartOptions) => {
      const result = start(bytes, args);
      assert.ok(result.allowed && 'generation' in result);
      return { ...result, generation: text(result.generation) };
    };
    const measure = (operation: 'resume' | 'before', lease: Lease) => {
      const result = call(operation, lease);
      assert.ok('windows' in result);
      return { ...result, generation: 'generation' in result ? text(result.generation) : undefined };
    };
    const generate = (args: Lease & { size: number }) => {
      const result = call('generate', args);
      assert.ok('windows' in result);
      return result;
    };
    const requestEnd = (generation: string, args?: Omit<Lease, 'generation' | 'drive'> & { drive?: string }) =>
      call('end', { drive: 'C', generation, stopped: true, ...args });
    const end = (...args: Parameters<typeof requestEnd>) => {
      const result = requestEnd(...args);
      assert.ok('released' in result && result.released);
      return result;
    };
    const complete = () => resumeLedger(dir, workId, work => {
      settle(work, 'build', 'completed', 3);
      return work;
    });
    return { dir, key, call, status, requestStart, requestEnd, start, started, measure, generate, end, complete };
  }
  return { root, volume, options, job, home };
}

export function sample(t: TestContext, reviewMode?: ReviewMode) {
  const base = setup(t, reviewMode);
  const task = base.job('Sample');
  const { generation } = task.started(4096);
  const key = { drive: 'C', generation };
  const result = task.generate({ ...key, size: 256 });
  assert.ok('generated' in result);
  const file = join(base.root, text(result.generated));
  task.end(generation);
  task.complete();
  const targetId = '1'.repeat(64), head = '2'.repeat(40);
  const roles: CompletedRole<CheckRole>[] = [];
  if (reviewMode === 'four-source') {
    resumeLedger(task.dir, 'Sample', work => {
      for (const [role, id] of [['harness-qa', 'qa'], ['harness-reviewer', 'independent']] as const)
        roles.push(completedRole({ work, targetId }, role, id, 'raw-' + id));
      return work;
    });
  }
  const work = readLedger(task.dir);
  assert.ok(work && typeof work.workId === 'string');
  const evidence = {
    work, targetId, requiredTests: ['suite'], ...(roles.length ? { roles } : {}),
    tests: [{ name: 'suite', targetId, exit: 0, count: 1, source: 'process' }],
    reviews: externalReviews({ workId: work.workId, targetId, head, localRef: 'local', cloudRef: 'cloud',
      mappingEvidence: 'comparison', ciEvidence: 'CI' }),
    findingDispositions: [],
  };
  const confirmation = { generation, head, merged: 'a'.repeat(64), accepted: 'b'.repeat(64),
    checked: 'c'.repeat(64), unused: 'd'.repeat(64), disposable: 'e'.repeat(64) };
  const plan = () => {
    const result = task.call('plan', { ...key, confirmation, evidence });
    assert.ok('plan' in result);
    return text(result.plan);
  };
  return { ...base, ...task, file, plan, request: { ...key, confirmation, evidence } };
}
