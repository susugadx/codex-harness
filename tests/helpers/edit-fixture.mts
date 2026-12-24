import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkEdit, checkEditTarget, createLedger, readLedger, reserve, reserveEdit, resumeLedger, settle, settleEdit } from '../../scripts/lib/work.mjs';
import type { LedgerFields, Reservation } from '../../scripts/lib/work.mjs';
import { namedTrials, type ReviewMode, type TerminalState } from '../../scripts/lib/work-trials.mjs';
import type { EditRequest } from '../../scripts/lib/edit-evidence.mjs';
import { gitExe, sha256 } from '../../scripts/lib/target.mjs';
import { ledgerDirectory } from './ledger-directory.mts';
import { externalReviews } from './review-input.mts';

export type Writer = Reservation & {
  role: EditRequest['role']; checkout: string; task: string; writes: readonly string[];
};
type Survey = Pick<Reservation, 'id' | 'task' | 'kind' | 'progress' | 'dependsOn'>;

export const workId = 'sample';
export const parent = { id: 'first', role: 'parent', agent: 'lead', task: 'code', checkout: 'one', writes: ['a', 'src'] } satisfies Writer;
export const fix = { ...parent, kind: 'fix', progress: sha256('issue'), id: 'fix', writes: ['src'] } satisfies Writer;

export function readWork(dir: string) {
  const work = readLedger(dir);
  assert.ok(work);
  return work;
}

export function attemptAt(work: LedgerFields, index: number) {
  namedTrials(work.attempts);
  const attempt = work.attempts.at(index);
  assert.ok(attempt);
  return attempt;
}

export function fixture(t: TestContext, options: { reviewMode?: ReviewMode; editRef?: string } = {}, startTime?: number) {
  const root = ledgerDirectory(t, 'edit-tree-');
  const dir = ledgerDirectory(t, 'edit-ledger-');
  const git = (...args: string[]) => execFileSync(gitExe, ['-C', root, '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  const put = (path: string, text: string) => writeFileSync(join(root, path), text);
  git('init', '-q', '-b', 'main', '--template=');
  mkdirSync(join(root, 'src'));
  put('a', 'base');
  put('src/b', 'text');
  git('add', 'a', 'src');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  createLedger(dir, workId, { reviewMode: 'two-source', editBase: base, ...options }, startTime);
  const start = (request: Writer) => reserveEdit(dir, workId, { ...request, editRoot: root });
  const check = (request: Writer, paths = request.writes) => checkEdit(dir, { workId, root, ...request, paths });
  const collect = (ticket: ReturnType<typeof checkEdit>, state: TerminalState = 'completed', recheck?: string) =>
    settleEdit(dir, ticket, root, state, recheck);
  const target = (scope: readonly string[] = ['a', 'src'], compare?: string) =>
    checkEditTarget(dir, workId, root, scope, compare);
  const completeTrial = (request: Reservation) => resumeLedger(dir, workId, work => {
    reserve(work, request);
    settle(work, request.id, 'completed');
    return work;
  });
  const completeSurvey = (request: Survey) => completeTrial({ ...request, role: 'explorer', agent: 'reader' });
  return { root, dir, git, put, base, start, check, collect, target, completeSurvey, completeTrial };
}

interface ReviewEvidence {
  work: LedgerFields; targetId: string; requiredTests: ['suite'];
  tests: [{ name: 'suite'; source: 'process'; count: 1; exit: 0; targetId: string }];
  reviews: ReturnType<typeof externalReviews>; findingDispositions: [];
}

export function reviewEvidence(work: LedgerFields, targetId: string): ReviewEvidence {
  return { work, targetId, requiredTests: ['suite'],
    tests: [{ name: 'suite', source: 'process', count: 1, exit: 0, targetId }],
    reviews: externalReviews({ workId, targetId, head: 'a'.repeat(40), localRef: 'local', cloudRef: 'cloud',
      mappingEvidence: 'matched', ciEvidence: 'passed' }), findingDispositions: [] };
}

export function evidence(work: LedgerFields, edits: ReturnType<typeof checkEditTarget>) {
  return { ...reviewEvidence(work, edits.targetId), edits };
}
