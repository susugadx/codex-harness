import { join } from 'node:path';
import { lstatSync, mkdirSync } from 'node:fs';
import { ledgerDirectory } from './ledger-directory.mjs';
import { createLedger, readLedger, reserve, resumeLedger, settle } from '../../scripts/lib/work.mjs';
import { spaceCommand } from '../../scripts/lib/space.mjs';
import { completedRole, externalReviews } from './review-input.mjs';

export const GiB = 1024 ** 3;

export function setup(t, reviewMode = 'two-source') {
  const home = ledgerDirectory(t, 'space-');
  const parent = join(home, 'AppData', 'Local');
  mkdirSync(parent, { recursive: true });
  const root = join(parent, 'codex-harness-space-v1');
  const volume = String(lstatSync(parent, { bigint: true }).dev);
  const options = { root, measure: () => ({ volume, freeBytes: 26 * GiB }) };
  spaceCommand(options, 'init');
  function job(workId, name = workId) {
    const dir = join(parent, name);
    createLedger(dir, workId, { reviewMode }, 1);
    resumeLedger(dir, workId, work => {
      reserve(work, { role: 'parent', agent: 'lead', id: 'build' }, 2);
      return work;
    });
    const key = { workId, attempt: 'build' };
    const call = (operation, args = {}) => spaceCommand(options, operation, dir, { ...key, ...args });
    const start = (bytes, args = {}) => call('start', { drive: 'C', system: 'windows', bytes, ...args });
    const end = generation => call('end', { drive: 'C', generation, stopped: true });
    const complete = () => resumeLedger(dir, workId, work => {
      settle(work, 'build', 'completed', 3);
      return work;
    });
    return { dir, key, call, start, end, complete };
  }
  return { root, volume, options, job, home };
}

export function sample(t, reviewMode) {
  const base = setup(t, reviewMode);
  const task = base.job('Sample');
  const { generation } = task.start(4096);
  const key = { drive: 'C', generation };
  const { generated } = task.call('generate', { ...key, size: 256 });
  const file = join(base.root, generated);
  task.end(generation);
  task.complete();
  const targetId = '1'.repeat(64), head = '2'.repeat(40);
  const roles = [];
  if (reviewMode === 'four-source') {
    resumeLedger(task.dir, 'Sample', work => {
      for (const [role, id] of [['harness-qa', 'qa'], ['harness-reviewer', 'independent']])
        roles.push(completedRole({ work, targetId }, role, id, 'raw-' + id));
      return work;
    });
  }
  const work = readLedger(task.dir);
  const evidence = {
    work, targetId, requiredTests: ['suite'], ...(roles.length ? { roles } : {}),
    tests: [{ name: 'suite', targetId, exit: 0, count: 1, source: 'process' }],
    reviews: externalReviews({ workId: work.workId, targetId, head, localRef: 'local', cloudRef: 'cloud',
      mappingEvidence: 'comparison', ciEvidence: 'CI' }),
    findingDispositions: [],
  };
  const confirmation = { generation, head, merged: 'a'.repeat(64), accepted: 'b'.repeat(64),
    checked: 'c'.repeat(64), unused: 'd'.repeat(64), disposable: 'e'.repeat(64) };
  return { ...base, ...task, file, request: { ...key, confirmation, evidence } };
}
