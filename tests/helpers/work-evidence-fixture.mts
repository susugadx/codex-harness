import assert from 'node:assert/strict';
import { ledgerRecord } from '../../scripts/lib/work-trials.mjs';
import type { ReportFields, ReportFinding } from '../../scripts/lib/review-sources.mjs';
import { sha256 } from '../../scripts/lib/target.mjs';
import { projectWorkBatch } from '../../scripts/lib/work-evidence.mjs';

export type Selection = Parameters<typeof projectWorkBatch>[1][number];
export type Job = Selection['job'];
type Checked = Selection['checked'];
export type Version = NonNullable<Checked['versions']>[number];
export type Turn = NonNullable<Version['local']>;
export type Review = NonNullable<Checked['reviews']>[number];
export type Coverage = NonNullable<Checked['turnUsage']>;
export type Usage = NonNullable<NonNullable<Job['attempts']>[number]['usage']>;

export function storedJob(job: Job): Job {
  const copy: unknown = JSON.parse(JSON.stringify(job));
  assert.ok(ledgerRecord(copy));
  const { project, workId, ledger } = copy;
  assert.ok(typeof project === 'string' && typeof workId === 'string' && ledgerRecord(ledger));
  return { ...copy, project, workId, ledger };
}

const project = sha256('project'), workId = 'sample', targetId = sha256('fixed');
const prior = sha256('prior');
const role = 'harness-qa';
const trial: { id: string; role: typeof role; started: number; ended: number; state: 'completed';
  kind: 'initial'; targetId: string } = { id: 'qa', role, started: 10, ended: 80, state: 'completed', kind: 'initial', targetId };
const saved = { session: 'private-session', turn: 'private-turn', targetId,
  model: 'gpt-6.2-sol', effort: 'high', answer: 'private-answer', tokens: 1000 };
const job = { project, workId, ledger: { workId, start: 1, attempts: [trial] } };
const projectWork = (data: Partial<Checked> = {}, original: Job = job) => {
  const checked = { project, workId, verified: true, ...data };
  const { input, snapshots } = projectWorkBatch({}, [{ job: original, checked }]);
  const snapshot = snapshots[0];
  assert.ok('review' in snapshot);
  return { job: input.jobs[0], snapshot };
};
const batch = (entry: Job) => ({ schemaVersion: 1, scopeId: sha256('scope'), period: { start: 0, end: 100 },
  jobs: [entry], inventoryComplete: false });
interface Token {
  type: 'token_usage_record' | 'token_count'; timestamp: number | string;
  payload: { turn_id: string; thread_id: string; response_id: string;
    usage: { input_tokens: number; cached_input_tokens: number; output_tokens: number; total_tokens: number } };
}
const token = (turn = saved.turn, id = 'private-response'): Token => ({
  type: 'token_usage_record', timestamp: 20,
  payload: { turn_id: turn, thread_id: saved.session, response_id: id,
    usage: { input_tokens: 20, cached_input_tokens: 12, output_tokens: 4, total_tokens: 24 } },
});
interface Fixture {
  versions: (Version & { qa: Turn & { targetId: string; answer: string; model: string | null; tokens: number } })[];
  turnUsage: Coverage & { records: Token[]; complete: boolean; scope: string };
  acceptance: NonNullable<Checked['acceptance']>;
  quality: { workId: string; targetId: string; requiredChecks: string; followupMs: number; regressions: number; reopened: number };
  responses?: Checked['responses'];
}
const evidence = (): Fixture => ({
  versions: [{ targetId, qa: { ...saved } }],
  turnUsage: { records: [token(), token()], complete: true, scope: 'exclusive' },
  acceptance: { workId, acceptedAt: 88, acceptedTarget: targetId },
  quality: { workId, targetId, requiredChecks: 'passed', followupMs: 100, regressions: 1, reopened: 0 },
});

const source = 'local-review';
type Action = 'fix' | 'refute' | 'defer' | 'accept' | 'duplicate';
type Finding = ReportFinding & { workId: string; targetId: string; cause: string | null };
function item(number: number, action: Action | null, carried = false) {
  const finding: Finding = { source, workId, targetId: carried ? prior : targetId, rawRef: 'private-reference',
    severity: 'P2', cause: 'private-cause', number };
  return { finding, carried, resolved: !!action, action,
    status: !action ? null : action === 'fix' ? 'fixed' : 'non-blocking' };
}
type Item = ReturnType<typeof item>;
interface ReviewInput {
  targetId: string; work: { workId: string; attempts?: unknown[] };
  tests?: { targetId: string; exit?: number }[];
  reviews?: { head?: string; local?: ReportFields; cloud?: ReportFields };
  findingDispositions?: Pick<Item, 'finding' | 'action' | 'status'>[];
  outstanding?: string[];
}
function record(items: Item[], target = targetId, blocked = false) {
  const n = (action: Action) => items.filter(i => i.action === action).length;
  const bySource: Record<ReportFinding['source'], number | null> = {
    'harness-qa': 0, 'harness-reviewer': 0, [source]: items.filter(i => !i.carried).length,
    'cloud-review': blocked ? null : 0 };
  const summary = { items, bySource, total: items.length, fixed: n('fix'), accepted: n('accept'),
    deferred: n('defer'), nonBlocking: items.filter(i => i.resolved && i.action !== 'fix').length,
    outcome: blocked ? 'blocked' : items.length ? 'justified' : 'zero' };
  const input: ReviewInput = { targetId: target, work: { workId } };
  const findingSummary: typeof summary & { head?: string } = summary;
  return { input, result: { findingSummary } };
}
const review = (...reviews: Review[]) => projectWork({ reviews }).snapshot.review;

type Latest = ReturnType<typeof review>['last'];
export function fourSource(last: Latest | undefined) {
  assert.ok(last && last.format === 'four-source');
  return last;
}
export function legacyObservation(last: Latest) {
  assert.ok(last && last.format === 'legacy');
  return last.observed;
}

export { project, workId, targetId, prior, role, trial, saved, job, projectWork, batch, token, evidence, source, item, record, review };
