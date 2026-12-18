import { sha256 } from '../../scripts/lib/target.mjs';
import { projectWorkBatch } from '../../scripts/lib/work-evidence.mjs';

const project = sha256('project'), workId = 'sample', targetId = sha256('fixed');
const prior = sha256('prior');
const role = 'harness-qa';
const trial = { id: 'qa', role, started: 10, ended: 80, state: 'completed', kind: 'initial', targetId };
const saved = { session: 'private-session', turn: 'private-turn', targetId,
  model: 'gpt-6.2-sol', effort: 'high', answer: 'private-answer', tokens: 1000 };
const job = { project, workId, ledger: { workId, start: 1, attempts: [trial] } };
const projectWork = (data = {}, original = job) => {
  const checked = { project, workId, verified: true, ...data };
  const { input, snapshots } = projectWorkBatch({}, [{ job: original, checked }]);
  return { job: input.jobs[0], snapshot: snapshots[0] };
};
const batch = entry => ({ schemaVersion: 1, scopeId: sha256('scope'), period: { start: 0, end: 100 },
  jobs: [entry], inventoryComplete: false });
const token = (turn = saved.turn, id = 'private-response') => ({
  type: 'token_usage_record', timestamp: 20,
  payload: { turn_id: turn, thread_id: saved.session, response_id: id,
    usage: { input_tokens: 20, cached_input_tokens: 12, output_tokens: 4, total_tokens: 24 } },
});
const evidence = () => ({
  versions: [{ targetId, qa: { ...saved } }],
  turnUsage: { records: [token(), token()], complete: true, scope: 'exclusive' },
  acceptance: { workId, acceptedAt: 88, acceptedTarget: targetId },
  quality: { workId, targetId, requiredChecks: 'passed', followupMs: 100, regressions: 1, reopened: 0 },
});

const source = 'local-review';
function item(number, action, carried = false) {
  const finding = { source, workId, targetId: carried ? prior : targetId, rawRef: 'private-reference',
    severity: 'P2', cause: 'private-cause', number };
  return { finding, carried, resolved: !!action, action,
    status: !action ? null : action === 'fix' ? 'fixed' : 'non-blocking' };
}
function record(items, target = targetId, blocked = false) {
  const n = action => items.filter(i => i.action === action).length;
  const bySource = { 'harness-qa': 0, 'harness-reviewer': 0, [source]: items.filter(i => !i.carried).length,
    'cloud-review': blocked ? null : 0 };
  const findingSummary = { items, bySource, total: items.length, fixed: n('fix'), accepted: n('accept'),
    deferred: n('defer'), nonBlocking: items.filter(i => i.resolved && i.action !== 'fix').length,
    outcome: blocked ? 'blocked' : items.length ? 'justified' : 'zero' };
  return { input: { targetId: target, work: { workId } }, result: { findingSummary } };
}
const review = (...reviews) => projectWork({ reviews }).snapshot.review;

export { project, workId, targetId, prior, role, trial, saved, job, projectWork, batch, token, evidence, source, item, record, review };
