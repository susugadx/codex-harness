import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkEdit, checkEditTarget, createLedger, reserve, reserveEdit, resumeLedger, settle, settleEdit } from '../../scripts/lib/work.mjs';
import { gitExe, sha256 } from '../../scripts/lib/target.mjs';
import { ledgerDirectory } from './ledger-directory.mjs';
import { externalReviews } from './review-input.mjs';

export const workId = 'sample';
export const parent = { id: 'first', role: 'parent', agent: 'lead', task: 'code', checkout: 'one', writes: ['a', 'src'] };
export const fix = { ...parent, kind: 'fix', progress: sha256('issue'), id: 'fix', writes: ['src'] };

export function fixture(t, options = {}, startTime) {
  const root = ledgerDirectory(t, 'edit-tree-');
  const dir = ledgerDirectory(t, 'edit-ledger-');
  const git = (...args) => execFileSync(gitExe, ['-C', root, '-c', 'user.name=Test',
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
  const completeTrial = request => resumeLedger(dir, workId, work => {
    reserve(work, request);
    settle(work, request.id, 'completed');
    return work;
  });
  const completeSurvey = request => completeTrial({ ...request, role: 'explorer', agent: 'reader' });
  return { root, dir, git, put, base, start, check, collect, target, completeSurvey, completeTrial };
}

export function evidence(work, edits) {
  const { targetId } = edits;
  return { work, edits, targetId, requiredTests: ['suite'],
    tests: [{ name: 'suite', source: 'process', count: 1, exit: 0, targetId }],
    reviews: externalReviews({ workId, targetId, head: 'a'.repeat(40), localRef: 'local', cloudRef: 'cloud',
      mappingEvidence: 'matched', ciEvidence: 'passed' }), findingDispositions: [] };
}
