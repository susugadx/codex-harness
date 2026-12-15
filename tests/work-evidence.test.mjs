import test from 'node:test';
import assert from 'node:assert/strict';
import { runObservation } from './helpers/observation-cli.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { observeWorkRecords } from '../scripts/lib/work-observation.mjs';
import { projectWorkBatch } from '../scripts/lib/work-evidence.mjs';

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

test('confirmed turn records feed the actual CLI once, without raw identifiers or answers', () => {
  const selected = projectWork(evidence(), { ...job, inventoryComplete: true });
  assert.doesNotMatch(JSON.stringify(selected), /private-|response_id|thread_id|turn_id/);
  const input = { ...batch(selected.job), inventoryComplete: true };
  const run = runObservation(input, ['--from-work']);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report, JSON.parse(JSON.stringify(observeWorkRecords(input))));
  assert.equal(report.usage.total.total, 24);
  assert.equal(report.usage.total.cachedInput, 12);
  assert.equal(report.usage.observationKeys.length, 1);
  const work = report.works[0];
  assert.equal(work.trials[0].key, selected.snapshot.turns[0].trial);
  assert.equal(work.trials[0].model, saved.model);
  assert.equal(work.elapsedThroughAcceptanceMs, 87);
  assert.equal(work.acceptedLifetimeUsage.total.total, 24);
  assert.equal(work.evidence.regressions, 1);
  assert.equal(work.evidence.reopened, 0);
  assert.equal(work.evidence.incorrectDecisions, null);
  assert.equal(report.usage.total.reasoning, null);
});

test('parent containment and conflicting exclusive claims stay with the existing meter', () => {
  const original = { ...job, ledger: { ...job.ledger, attempts: [trial, { ...trial, id: 'lead', role: 'parent' }] },
    attempts: [{ id: 'qa', parent: 'lead' }] };
  const data = evidence();
  const receipt = { workId, targetId, session: saved.session, turn: 'lead-turn', attemptId: 'lead',
    records: [token('lead-turn')], scope: 'inclusive', complete: true };
  const observe = () => observeWorkRecords(batch(projectWork({ ...data, responses: [receipt] }, original).job));
  assert.equal(observe().usage.total, null);
  assert.equal(observe().usage.observed.total, 24);
  receipt.scope = 'exclusive';
  assert.equal(observe().usage.observed, null);
  receipt.targetId = prior;
  assert.throws(observe, /conflicting/);
});

test('missing, unverified, unmatched and contradictory records never create an accepted zero', () => {
  const empty = projectWork();
  const before = observeWorkRecords(batch(empty.job));
  assert.equal(before.usage.total, null);
  assert.equal(before.works[0].elapsedThroughAcceptanceMs, null);
  assert.deepEqual(before.intake.issues.map(i => i.reason), ['usage-source-unavailable']);
  assert.equal(empty.snapshot.review.last, null);
  assert.equal(empty.snapshot.formalVersions, null);
  assert.deepEqual(projectWork({}, { project, workId, ledger: null }).snapshot.issues, ['ledger-unavailable']);
  assert.throws(() => projectWork({ verified: false }), /conflicting/);
  for (const corrupt of [
    d => d.project = prior, d => d.workId = 'other', d => d.acceptance.workId = 'other',
    d => d.quality.targetId = prior, d => d.versions[0].qa.targetId = prior,
    d => d.versions[0].qa.verified = false, d => d.versions[0].qa.role = 'harness-reviewer',
    d => d.turnUsage.records[0].payload.thread_id = 'other',
    d => d.turnUsage.records[0].payload.turn_id = 'other',
    d => d.turnUsage.records[0].payload.usage.total_tokens++,
    d => d.turnUsage.records[0].type = 'token_count', d => d.turnUsage.records[0].timestamp = '09:00',
  ]) {
    const data = evidence();
    corrupt(data);
    assert.throws(() => projectWork(data), /conflicting/);
  }
  const data = evidence();
  delete data.turnUsage.scope;
  assert.equal(observeWorkRecords(batch(projectWork(data).job)).usage.observed, null);
  assert.throws(() => projectWork(data, { ...job, acceptedAt: 90 }), /conflicting/);
  assert.throws(() => projectWork(data, { ...job, attempts: [{ id: trial.id, usage: {} }] }), /conflicting/);
  const different = projectWork({ acceptance: { workId, acceptedAt: 85, acceptedTarget: prior } });
  assert.equal(observeWorkRecords(batch(different.job)).works[0].outcome, 'acceptance-unconfirmed');
});

test('restarts verify retained trials, not a second ledger with a reused work ID', () => {
  const retry = { ...trial, id: 'retry', kind: 'infra-retry' };
  const resumed = { ...job, ledger: { ...job.ledger, attempts: [trial, retry] } };
  const inspection = { id: sha256('inspection'), kind: 'independent' };
  const versions = [{ targetId, inspections: [inspection] }, { targetId, inspections: [inspection] },
    { targetId: prior, inspections: [{ id: sha256('again'), kind: 'repeat' }] }];
  const { snapshot } = projectWork({ previousLedger: job.ledger, versions }, resumed);
  assert.equal(snapshot.formalVersions, 2);
  assert.equal(snapshot.infraRetries, 1);
  assert.equal(snapshot.inspections.length, 2);
  assert.throws(() => projectWork(evidence(), resumed), /conflicting/);
  const data = evidence();
  data.versions[0].qa.attemptId = retry.id;
  assert.equal(projectWork(data, resumed).job.attempts[0].id, retry.id);
  for (const previousLedger of [null, { ...job.ledger, start: 0 },
    { ...job.ledger, attempts: [{ ...trial, ended: 79 }] }, resumed.ledger])
    assert.throws(() => projectWork({ previousLedger }), /conflicting/);
});

test('E1 durations and role totals do not create events or fabricate a local trial window', () => {
  const version = { version: 1, targetId, regular: { targetId, started: 11, ended: 18 },
    qa: saved, local: { ...saved, turn: 'local' } };
  const metrics = { versions: 1, checks: [{ version: 1, nodeSeconds: 0.006, localOverlap: 0.005 }],
    roles: { qa1: { seconds: 0.06, tokens: token().payload.usage },
      local1: { seconds: 0.01, tokens: { input_tokens: 2, output_tokens: 1 } } } };
  const read = () => projectWork({ versions: [version], metrics });
  const { snapshot, job: entry } = read();
  assert.equal(projectWork({ versions: [version], metrics }, { ...job, inventoryComplete: true }).job.inventoryComplete, false);
  assert.equal(snapshot.checks[0].regularMs, 7);
  assert.equal(snapshot.checks[0].localOverlap, 0.005);
  assert.equal(snapshot.turns[0].measured.uncachedInput, 8);
  assert.equal(snapshot.turns[1].measured.uncachedInput, null);
  assert.equal(snapshot.turns[0].counterEnd, 1000);
  assert.equal(snapshot.inspections, null);
  assert.equal(entry.external, undefined);
  assert.equal(observeWorkRecords(batch(entry)).usage.observed, null);
  Object.assign(version.local, { exit: 0, started: 19, ended: 29 });
  const local = projectWork({ versions: [version], metrics,
    turnUsage: { records: [token('local')], scope: 'exclusive' } });
  const report = observeWorkRecords(batch(local.job));
  assert.equal(report.stages['local-review'].starts, 1);
  assert.equal(report.usage.observed.total, 24);
  assert.equal(report.usage.total, null);
  metrics.checks[0].version = 2;
  assert.throws(read, /conflicting/);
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

test('同じ検査回の別の写しで同じ原文を独立した経路として数えない', () => {
  const report = { workId, targetId, rawRef: 'report', verified: true, readOk: true, findings: [], count: 0 };
  const local = { ...record([]), rawRef: 'round' };
  local.input.reviews = { local: report };
  const other = { rawRef: 'round', input: { targetId, reviews: { cloud: { ...report, head: 'a'.repeat(40) } } } };
  for (const rawRef of ['round ', ' round', '', 42]) {
    assert.throws(() => review({ ...local, rawRef }, { ...other, rawRef }), /conflicting/);
  }
  const incomplete = structuredClone(other);
  incomplete.input.reviews.cloud.rawRef = '';
  assert.equal(review(incomplete, local).last.outcome, 'zero');
  assert.equal(review(local, incomplete).last, null);
  const one = record([]);
  one.input.reviews = { ...local.input.reviews, ...other.input.reviews };
  assert.throws(() => review(one), /conflicting/);
  assert.equal(review({ input: other.input }, { input: local.input, result: local.result }).last.outcome, 'zero');
  one.input.reviews.cloud = { ...one.input.reviews.cloud, rawRef: 'another' };
  assert.equal(review(one).last.outcome, 'zero');
  const qa = { rawRef: 'round', input: { targetId, roles: [{ ...report, role, attemptId: trial.id, agent: 'peer' }] } };
  const original = { ...job, ledger: { ...job.ledger, attempts: [{ ...trial, agent: 'peer' }] } };
  const read = (...reviews) => projectWork({ reviews }, original).snapshot.review;
  const projected = projectWork({ reviews: [qa] }, original);
  assert.doesNotMatch(JSON.stringify(projected), /peer/);
  assert.equal(original.ledger.attempts[0].agent, 'peer');
  for (const copy of [other, qa]) {
    assert.throws(() => read(local, copy), /conflicting/);
    assert.throws(() => read(copy, local), /conflicting/);
    const partial = structuredClone(copy);
    delete (partial.input.roles?.[0] ?? partial.input.reviews.cloud).findings;
    assert.throws(() => read(partial, local), /conflicting/);
  }
  for (const mismatch of [{ agent: 'another' }, { attemptId: 'unknown' }, { targetId: prior }]) {
    const copy = structuredClone(qa);
    Object.assign(copy.input.roles[0], mismatch);
    assert.equal(read(copy, local).last.outcome, 'zero');
  }
  const unbound = structuredClone(qa);
  delete unbound.input.roles[0].targetId;
  const old = { ...job, ledger: { ...job.ledger, attempts: [{ ...trial, agent: 'peer', targetId: undefined }] } };
  assert.equal(projectWork({ reviews: [unbound, local] }, old).snapshot.review.last.outcome, 'zero');
  const supplemented = { ...old, attempts: [{ id: trial.id, targetId }] };
  assert.throws(() => projectWork({ reviews: [qa, local] }, supplemented), /conflicting/);
  assert.equal(projectWork({ reviews: [qa] }, supplemented).snapshot.review.last, null);
  assert.equal(old.ledger.attempts[0].targetId, undefined);
  const resultOnly = { ...record([item(1, 'refute')]), rawRef: 'round' };
  const tracked = { ...report, rawRef: 'private-reference', attemptId: 'trace', count: 1,
    findings: [{ severity: 'P2', cause: 'private-cause' }] };
  assert.equal(read({ ...resultOnly, input: { targetId, reviews: { local: tracked } } }).last.outcome, 'justified');
  const cloud = structuredClone(other);
  cloud.input.reviews.cloud.rawRef = 'private-reference';
  assert.throws(() => read(cloud, resultOnly), /conflicting/);
  const carried = item(1, 'fix', true);
  assert.throws(() => read(cloud, { ...record([carried]), rawRef: 'round' }), /conflicting/);
  const history = { rawRef: 'round', input: { targetId, reviews: { previous: [carried.finding] } } };
  const priorResult = { ...record([carried]), rawRef: 'round' };
  assert.equal(read(history, priorResult).last.carried, 1);
  assert.throws(() => read(history, { ...cloud, result: local.result }), /conflicting/);
  const repeated = structuredClone(cloud);
  repeated.input.reviews.cloud.targetId = prior;
  assert.equal(read(repeated, { ...cloud, result: local.result }).last.outcome, 'zero');
  repeated.input.reviews.cloud.head = 'b'.repeat(40);
  assert.throws(() => read(repeated, { ...cloud, result: local.result }), /conflicting/);
  assert.equal(read(local, structuredClone(local)).last.outcome, 'zero');
  assert.equal(read({ ...other, rawRef: 'earlier' }, local).last.outcome, 'zero');
  const blocked = record([], targetId, true);
  assert.equal(read(other, { ...local, result: blocked.result }).last.outcome, 'blocked');
  local.result.findingSummary.optional = undefined;
  assert.deepEqual(read(local, JSON.parse(JSON.stringify(local))), read(local));
  const pending = { ...record([item(1, null)], targetId, true), rawRef: 'round' };
  assert.throws(() => read({ ...cloud, result: local.result }, pending), /conflicting/);
  assert.throws(() => read(pending, { ...cloud, result: local.result }), /conflicting/);
  assert.equal(read({ ...pending, rawRef: 'previous' }, resultOnly).last.outcome, 'justified');
  assert.equal(read(other, qa).last, null);
});

test('legacy summary zero preserves three separate local dispositions without claiming all sources', () => {
  const legacy = { targetId, decision: { findingSummary: { total: 0 } }, localFindingCount: 3,
    localDecisions: ['defer', 'refute', 'defer'].map((action, i) =>
      ({ number: i + 1, action, confirmed: true, turn: 'local', targetId, status: 'non-blocking' })) };
  const result = review(legacy);
  assert.equal(result.last.latest, null);
  assert.equal(result.last.observed.local, 3);
  assert.equal(result.last.observed.localActions.defer, 2);
  assert.equal(result.last.observed.localActions.refute, 1);
  assert.equal(result.observed, null);
  legacy.localDecisions[0].targetId = prior;
  assert.throws(() => review(legacy), /conflicting/);
});

test('D separates one latest deferral from 26 confirmed fixes without leaking raw findings', () => {
  const items = Array.from({ length: 26 }, (_, i) => item(i + 1, 'fix', true));
  const deferred = item(1, 'defer');
  deferred.finding.rawRef = 'private-new';
  const last = record([...items, deferred]);
  const result = review(last, last);
  assert.equal(result.last.latest, 1);
  assert.equal(result.last.carried, 26);
  assert.equal(result.observed.distinct, 27);
  assert.equal(result.observed.actions.defer, 1);
  assert.equal(result.observed.fixedBySource[source], 26);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test('E1 four prior fixes retain identity through pending, carry and finish', () => {
  const old = Array.from({ length: 4 }, (_, i) => item(i + 1, null));
  for (const i of old) i.finding.targetId = prior;
  const pending = record(old, prior, true);
  assert.equal(review(pending).last.latest, null);
  const confirmed = record(old.map(i => item(i.finding.number, 'fix', true)));
  const result = review(pending, confirmed, confirmed);
  assert.equal(result.last.latest, 0);
  assert.equal(result.last.carried, 4);
  assert.equal(result.observed.distinct, 4);
  assert.equal(result.observed.actions.fix, 4);
  assert.equal(result.observed.pending, 0);
  assert.ok(result.observed.items.every(i => !i.firstSeenCarried));
  confirmed.result.findingSummary.items[0].finding.cause = 'changed';
  assert.throws(() => review(pending, confirmed), /conflicting/);
});

test('actions are counted from resolved decisions only, contradictions stop projection', () => {
  const result = record(['refute', 'accept', 'duplicate', 'defer'].map((a, i) => item(i + 1, a)));
  assert.deepEqual(review(result).observed.actions, { fix: 0, refute: 1, accept: 1, duplicate: 1, defer: 1 });
  assert.equal(review(record([])).last.latest, 0);
  assert.equal(review(record([], targetId, true)).observed, null);
  for (const change of [s => s.bySource[source]++, s => s.items[0].finding.workId = 'another',
    s => s.items[0].finding.number++, s => s.accepted--, s => s.items[0].resolved = false]) {
    const copy = structuredClone(result);
    change(copy.result.findingSummary);
    assert.throws(() => review(copy), /conflicting/);
  }
});

test('missing output or coverage is distinct from zero and unbound events are rejected', () => {
  const data = evidence();
  data.turnUsage.records.pop();
  delete data.turnUsage.records[0].payload.usage.output_tokens;
  const report = observeWorkRecords(batch(projectWork(data).job));
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observed, null);
  assert.ok(report.usage.reasons.includes('missing_counts'));
  assert.throws(() => projectWork({ ...data, versions: [] }), /conflicting/);
  assert.throws(() => projectWork({ ...data, reviews: [record([], prior)] }), /conflicting/);
});

test('same Cloud origin on the same HEAD is counted once across target rechecks', () => {
  const cloud = target => {
    const entry = item(1, 'accept');
    entry.finding = { ...entry.finding, source: 'cloud-review', head: 'a'.repeat(40), targetId: target };
    const result = record([entry], target);
    Object.assign(result.result.findingSummary.bySource, { 'cloud-review': 1, 'local-review': 0 });
    return result;
  };
  const a = cloud(prior), b = cloud(targetId);
  assert.equal(review(a, b).observed.distinct, 1);
  b.result.findingSummary.items[0].finding.head = 'b'.repeat(40);
  assert.throws(() => review(a, b), /conflicting/);
});

test('saved finish projects its own target even with prior test history', () => {
  const current = record([]);
  const tests = [{ targetId: prior, exit: 1 }, { targetId, exit: 0 }];
  current.input.tests = tests;
  assert.equal(review(current).last.latest, 0);
  assert.equal(review({ targetId, tests, decision: { findingSummary: { total: 0 } } }).last.format, 'legacy');
  assert.throws(() => review({ tests, result: current.result }), /conflicting/);
  assert.throws(() => review({ ...current, targetId: prior }), /conflicting/);
});

test('confirmed legacy target and equivalent saved events survive a JSON round trip', () => {
  const original = { ...job, ledger: { ...job.ledger, attempts: [{ ...trial, targetId: undefined }] },
    attempts: [{ id: trial.id, targetId }] };
  const data = evidence();
  data.versions[0].qa.attemptId = trial.id;
  data.versions[0].local = { ...saved, turn: 'local', exit: 0, started: 10, ended: 40 };
  data.turnUsage.records.push(token('local', 'other'));
  const stored = JSON.parse(JSON.stringify(projectWork(data, original).job));
  assert.equal(stored.attempts[0].usage.rows.length, 1);
  delete stored.attempts[0].usage.rows[0].counts.reasoning;
  const again = projectWork(data, stored).job;
  assert.equal(again.external.length, 1);
  assert.equal(again.ledger.attempts[0].targetId, undefined);
  assert.equal(observeWorkRecords(batch(again)).usage.observed.total, 48);
  stored.attempts[0].usage.rows[0].counts.input++;
  const conflict = observeWorkRecords(batch(projectWork(data, stored).job));
  assert.ok(conflict.usage.reasons.includes('conflicting_id'));
  assert.equal(conflict.usage.total, null);
  assert.throws(() => projectWork(data, { ...job, attempts: [{ id: trial.id, targetId: prior }] }), /conflicting/);
});

test('unavailable local intervals do not discard other confirmed usage', () => {
  for (const window of [{}, { started: 10 }, { ended: 25 }]) {
    const data = evidence();
    const local = { ...saved, turn: 'local', ...window };
    data.versions[0].local = local;
    const event = token('local', 'local-response');
    if (window.started) local.responses = { records: [event] };
    else data.turnUsage.records.push(event);
    const projected = projectWork(data);
    assert.ok(projected.snapshot.issues.includes('external-window-unavailable'));
    assert.equal(projected.job.external, undefined);
    const complete = { ...batch(job), inventoryComplete: true };
    const input = projectWorkBatch(complete, [{ job, checked: { ...data, workId, project, verified: true } }]).input;
    assert.equal(observeWorkRecords(input).stages['local-review'].elapsedInPeriodMs, null);
    assert.equal(complete.inventoryComplete, true);
    assert.equal(observeWorkRecords(batch(projected.job)).usage.observed.total, 24);
    assert.equal(projectWork(data, { ...job, inventoryComplete: true }).job.inventoryComplete, false);
    event.payload.thread_id = 'other';
    assert.throws(() => projectWork(data), /conflicting/);
  }
});

test('an acceptance cannot silently inherit pre-acceptance quality from an older target', () => {
  const { quality, acceptance } = evidence();
  const stored = projectWork({ quality }).job;
  assert.throws(() => projectWork({ acceptance: { ...acceptance, acceptedTarget: prior } }, stored), /conflicting/);
  assert.throws(() => projectWork({ acceptance, quality: { workId, targetId } }, stored), /conflicting/);
  assert.equal(projectWork({ acceptance, quality }, stored).job.quality.regressions, 1);
  for (const acceptedAt of [undefined, null]) {
    const undated = { ...stored, acceptedAt, acceptedTarget: targetId };
    assert.throws(() => projectWork({ acceptance }, undated), /conflicting/);
    assert.throws(() => projectWork({ acceptance, quality: { ...quality, reopened: null } }, undated), /conflicting/);
    const dated = projectWork({ acceptance, quality }, undated).job;
    assert.deepEqual(projectWork({ acceptance }, dated).job.quality, dated.quality);
  }
});

test('a missing last review preserves known history without attributing it to the newer version', () => {
  const old = item(1, 'refute');
  old.finding.targetId = prior;
  const reviews = [record([old], prior)];
  const { review } = projectWork({ versions: [{ targetId: prior }, { targetId }], reviews }).snapshot;
  assert.equal(review.last, null);
  assert.equal(review.lastAvailable.latest, 1);
  assert.equal(review.observed.actions.refute, 1);
  assert.ok(review.issues.includes('review-unavailable'));
  assert.throws(() => projectWork({ versions: [{ targetId }], reviews }), /conflicting/);
});

test('explicit nulls can be filled and a verified model does not require a known effort', () => {
  const data = evidence();
  delete data.versions[0].qa.effort;
  const original = { ...job, acceptedAt: null, acceptedTarget: null, quality: { requiredChecks: null } };
  const entry = projectWork(data, original).job;
  const [work] = observeWorkRecords(batch(entry)).works;
  assert.equal(work.trials[0].model, saved.model);
  assert.equal(work.trials[0].effort, null);
  assert.equal(work.elapsedThroughAcceptanceMs, 87);
  assert.equal(work.evidence.requiredChecks, 'passed');
  assert.throws(() => projectWork(data, { ...original, acceptedTarget: prior }), /conflicting/);
});

test('explicit missing reviews and absent records keep the same last available evidence', () => {
  const versions = [{ targetId: prior }, { targetId }];
  const missing = { input: { targetId }, result: { status: '未完了・判断待ち' } };
  for (const old of [record([], prior), { targetId: prior, localFindingCount: 3,
    decision: { findingSummary: { total: 0 } } }]) {
    const read = reviews => projectWork({ versions, reviews }).snapshot.review;
    const expected = read([old]);
    assert.equal(expected.last, null);
    assert.ok(expected.lastAvailable);
    assert.deepEqual(read([old, missing, missing]), expected);
    assert.throws(() => read([old, { ...missing, workId: 'other' }]), /conflicting/);
    const recovered = read([old, missing, record([])]);
    assert.equal(recovered.last.latest, 0);
    assert.equal(recovered.lastAvailable, undefined);
  }
});

test('legacy external id identifies one local turn and unverified settings stay unknown', () => {
  const local = { ...saved, turn: 'local', exit: 0, started: 10, ended: 40 };
  const entry = { id: 'manual', role: source, targetId, modelEvidence: sha256(local.turn),
    verified: true, model: local.model, speed: 'standard', started: 10, ended: 40, state: 'completed' };
  const old = { ...job, external: [entry], attempts: [{ id: 'qa', speed: 'fast', effort: 'high' }] };
  const selected = evidence();
  selected.versions[0].local = local;
  delete selected.versions[0].qa.effort;
  const { job: current } = projectWork(selected, old);
  assert.deepEqual(current.external.map(a => a.id), ['manual']);
  const { trials } = observeWorkRecords(batch(current)).works[0];
  assert.equal(trials.find(t => t.role === role).speed, null);
  assert.equal(trials.find(t => t.role === role).effort, null);
  assert.equal(trials.find(t => t.role === source).speed, 'standard');
  assert.equal(old.attempts[0].speed, 'fast');
  assert.throws(() => projectWork(selected, { ...old, external: [entry, { ...entry, id: 'other' }] }), /conflicting/);
  const unknown = { ...old, external: [{ ...entry, modelEvidence: sha256('old') }] };
  assert.throws(() => projectWork(selected, unknown), /conflicting/);
  local.attemptId = 'manual';
  assert.equal(projectWork(selected, unknown).job.external.length, 1);
  local.attemptId = 'different';
  assert.throws(() => projectWork(selected, old), /conflicting/);
});

test('complementary subcounts reach the meter and conflicting copies are quarantined', () => {
  const data = evidence();
  const stored = projectWork(data).job;
  for (const row of stored.attempts[0].usage.rows) row.counts.cachedInput = null;
  const report = () => observeWorkRecords(batch(projectWork(data, stored).job)).usage;
  assert.equal(report().observed.cachedInput, 12);
  assert.equal(report().observed.total, 24);
  stored.attempts[0].usage.rows[0].counts.cachedInput = 1;
  assert.ok(report().reasons.includes('conflicting_id'));
  assert.equal(report().observed, null);
});

test('a blocked finish can identify findings even when only old tests were available', () => {
  const blocked = record([item(1, null)], targetId, true);
  blocked.input.tests = [{ targetId: prior }];
  assert.equal(review(blocked).observed.pending, 1);
  assert.equal(review(blocked).last.outcome, 'blocked');
});

test('mixed batch coverage only counts explicitly confirmed empty turns as zero', () => {
  const data = evidence();
  const local = { ...saved, turn: 'local', exit: 0, started: 10, ended: 40 };
  data.versions[0].local = local;
  const actual = () => observeWorkRecords(batch(projectWork(data).job)).works[0].trials.find(t => t.role === source);
  assert.equal(actual().source, null);
  local.responses = { scope: 'exclusive', complete: true, records: [] };
  assert.equal(actual().usage.total.total, 0);
});

test('old verified model references remain valid for the same trial', () => {
  const old = { ...job, attempts: [{ id: 'qa', verified: true, modelEvidence: sha256('receipt'),
    model: saved.model, speed: 'standard' }] };
  const projected = projectWork(evidence(), old);
  assert.equal(projected.job.attempts[0].modelEvidence, sha256('receipt'));
  assert.equal(projected.snapshot.turns[0].key, sha256(saved.turn));
  assert.equal(projected.job.attempts[0].speed, 'standard');
  old.attempts[0].model = 'gpt-6.3-astra';
  assert.throws(() => projectWork(evidence(), old), /conflicting/);
});

test('a missing local endpoint does not mask an existing external id conflict', () => {
  const local = { ...saved, attemptId: 'manual', started: 10 };
  const external = [{ id: 'manual', role: 'cloud-review', state: 'running', targetId, started: 10 }];
  assert.throws(() => projectWork({ versions: [{ targetId, local }] }, { ...job, external }), /conflicting/);
});

test('unknown execution settings are not copied into the projected input', () => {
  const data = evidence();
  data.versions[0].qa.effort = 'private-setting';
  data.versions[0].local = { ...saved, turn: 'local', exit: 0, started: 10, ended: 20, model: 'private-model' };
  const projected = projectWork(data);
  assert.doesNotMatch(JSON.stringify(projected), /private-/);
  const { trials } = observeWorkRecords(batch(projected.job)).works[0];
  assert.equal(trials.find(t => t.role === role).effort, null);
  assert.equal(trials.find(t => t.role === source).model, null);
});

test('calendar dates cannot overflow into the next observation period', () => {
  const data = evidence();
  const at = timestamp => {
    for (const event of data.turnUsage.records) event.timestamp = timestamp;
    return projectWork(data).job.attempts[0].usage.rows[0].at;
  };
  assert.equal(at('2028-02-29T08:30:00.123+09:00'), Date.parse('2028-02-28T23:30:00.123Z'));
  assert.throws(() => at('2027-02-29T00:00:00Z'), /conflicting/);
  assert.throws(() => at('2028-02-29T24:00:00Z'), /conflicting/);
});

test('direct receipts and version turns share a single trial binding', () => {
  const parent = { ...trial, id: 'lead', role: 'parent' };
  const original = { ...job, ledger: { ...job.ledger, attempts: [trial, parent] } };
  const receipt = (attemptId, turn, id) => ({ attemptId, turn, session: saved.session, targetId, workId,
    records: [token(turn, id)], scope: 'exclusive', complete: true });
  const lead = receipt('lead', 'parent-turn', 'a');
  const qa = receipt('qa', saved.turn, 'b');
  const direct = responses => projectWork({ responses }, original);
  assert.equal(observeWorkRecords(batch(direct([lead, qa, lead]).job)).usage.observed.total, 48);
  assert.throws(() => direct([lead, receipt('qa', lead.turn, 'b')]), /conflicting/);
  assert.throws(() => direct([qa, receipt('qa', 'different', 'b')]), /conflicting/);
  assert.throws(() => projectWork({ ...evidence(), responses: [receipt('lead', saved.turn, 'a')] }, original));
  assert.throws(() => direct([{ ...lead, verified: false }]), /conflicting/);
});

test('an explicit saved attempt can supply a missing target without overriding a known one', () => {
  const original = { ...job, ledger: { ...job.ledger, attempts: [{ ...trial, targetId: undefined }] } };
  const data = evidence();
  assert.throws(() => projectWork(data, original), /conflicting/);
  data.versions[0].qa.attemptId = 'qa';
  const projected = projectWork(data, original).job;
  assert.equal(projected.attempts[0].targetId, targetId);
  assert.equal(original.ledger.attempts[0].targetId, undefined);
  assert.throws(() => projectWork(data, { ...original, attempts: [{ id: 'qa', targetId: prior }] }));
});

test('running external trials require a verified binding and consistent completion', () => {
  const old = { id: 'manual', role: source, targetId, state: 'running', started: 10,
    observedThrough: 20, ended: null, modelEvidence: sha256(saved.turn), verified: false };
  const local = { ...saved };
  const read = () => projectWork({ versions: [{ targetId, local }] }, { ...job, external: [old] });
  assert.throws(read, /conflicting/);
  local.attemptId = old.id;
  assert.ok(!read().snapshot.issues.includes('external-window-unavailable'));
  assert.equal(read().job.external[0].observedThrough, 20);
  local.exit = 0;
  local.ended = 19;
  assert.throws(read);
  local.ended = 30;
  const [finished] = read().job.external;
  assert.equal(finished.state, 'completed');
  assert.equal(finished.ended, 30);
  assert.equal(old.state, 'running');
  local.started = 11;
  assert.throws(read, /conflicting/);
});

test('reject invalid quality and coverage before writing projected JSON', () => {
  for (const change of [d => d.turnUsage.completeThrough = 'private-value',
    d => d.quality.requiredChecks = 'private-value', d => d.quality.regressions = { invalid: true }]) {
    const data = evidence();
    change(data);
    assert.throws(() => projectWork(data), error => !error.message.includes('private-value'));
  }
});

test('restored details do not change the original position or hide known contradictions', () => {
  const missing = item(1, null);
  missing.finding.cause = null;
  const pending = record([missing], targetId, true);
  const complete = record([item(1, 'defer')]);
  const projected = review(pending, complete);
  assert.equal(projected.observed.distinct, 1);
  assert.equal(projected.observed.actions.defer, 1);
  const changed = structuredClone(complete);
  changed.result.findingSummary.items[0].finding.cause = 'other';
  assert.throws(() => review(complete, pending, changed), /conflicting/);
  const result = projectWork({ versions: [{ targetId: prior }, { targetId }],
    reviews: [complete, { targetId: prior, result: null }] });
  assert.equal(result.snapshot.review.last.latest, 1);
});

test('same-HEAD pending copies with restored cause remain one unsettled finding', () => {
  const current = item(1, null);
  current.finding = { ...current.finding, source: 'cloud-review', head: 'a'.repeat(40) };
  const old = { ...current, carried: true, finding: { ...current.finding, targetId: prior, cause: null } };
  const gate = record([current, old], targetId, true);
  gate.result.findingSummary.bySource[source] = 0;
  const result = review(gate);
  assert.equal(result.observed.pending, 1);
  assert.equal(result.last.outcome, 'blocked');
  assert.equal(result.last.latest, null);
  assert.equal(result.last.carried, 0);
  assert.ok(result.issues.includes('review-position-conflict'));
  assert.equal(result.observed.items[0].source, null);
  old.finding.cause = 'different';
  const reversed = structuredClone(gate);
  reversed.result.findingSummary.items.reverse();
  const earlier = record([old], targetId, true);
  for (const copy of [gate, reversed]) {
    const pending = review(copy);
    assert.deepEqual(pending, result);
    assert.equal(pending.observed.items[0].firstSeenCarried, false);
    assert.equal(pending.observed.items[0].action, null);
    assert.deepEqual(review(copy, structuredClone(copy)), pending);
    assert.equal(review(earlier, copy).observed.items[0].firstSeenCarried, true);
  }
});

test('unlocated local copies hold conflicting origins while unrelated events remain visible', () => {
  const data = evidence();
  data.versions[0].local = { ...saved, turn: 'local', started: 10 };
  data.turnUsage.records.push(token('local'), token(saved.turn, 'unrelated'));
  const result = projectWork(data, { ...job, inventoryComplete: true });
  assert.ok(result.snapshot.issues.includes('usage-origin-unavailable'));
  assert.equal(result.job.inventoryComplete, false);
  const report = observeWorkRecords(batch(result.job));
  assert.equal(report.usage.observed.total, 24);
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observationKeys.length, 1);
});

test('incomplete inspection preserves verified usage and repeated copies of the same turn', () => {
  const data = evidence();
  data.versions[0].qa.incomplete = true;
  data.versions.push(structuredClone(data.versions[0]));
  const result = projectWork(data);
  assert.ok(result.snapshot.issues.includes('inspection-incomplete'));
  assert.equal(result.snapshot.formalVersions, 1);
  assert.equal(result.snapshot.turns.length, 1);
  assert.equal(observeWorkRecords(batch(result.job)).usage.observed.total, 24);
  assert.equal(result.snapshot.review.last, null);
});

test('check coverage before grouping empty batches and reject malformed usage', () => {
  assert.throws(() => projectWork({ turnUsage: { scope: 'private-value', records: [] } }), /conflicting/);
  const data = evidence();
  data.turnUsage.records[0].payload.usage = 'private-value';
  assert.throws(() => projectWork(data), /conflicting/);
});

test('blocked origin collisions remain pending, not attributable to a particular source', () => {
  const local = item(1, null);
  const cloud = item(1, null);
  cloud.finding = { ...cloud.finding, source: 'cloud-review', head: 'b'.repeat(40), severity: 'P1' };
  const gate = record([local, cloud], targetId, true);
  gate.result.findingSummary.bySource[source] = null;
  const { snapshot, job: entry } = projectWork({ ...evidence(), reviews: [gate] });
  assert.ok(snapshot.review.issues.includes('review-position-conflict'));
  assert.equal(snapshot.review.observed.pending, 1);
  assert.equal(snapshot.review.observed.items[0].source, null);
  assert.equal(observeWorkRecords(batch(entry)).usage.observed.total, 24);
});

test('retrieving a local window before or after its missing copy gives the same single trial', () => {
  const local = { ...saved, turn: 'local', started: 10 };
  const partial = { targetId, local };
  const done = { targetId, local: { ...local, attemptId: 'manual', exit: 0, ended: 50 } };
  const turnUsage = { scope: 'exclusive', complete: true, records: [token('local'), token('local')] };
  const project = versions => projectWork({ versions, turnUsage });
  const expected = project([done]);
  assert.equal(expected.job.external.length, 1);
  assert.equal(expected.job.external[0].usage.rows.length, 1);
  assert.deepEqual(project([partial, done]), expected);
  assert.deepEqual(project([done, partial]), expected);
  assert.equal(observeWorkRecords(batch(expected.job)).usage.observed.total, 24);
  local.started = 5;
  assert.throws(() => project([partial, done]), /conflicting/);
});

test('withholding one origin does not extend the confirmed coverage of unrelated rows', () => {
  const data = evidence();
  data.turnUsage.completeThrough = 25;
  data.versions[0].local = { ...saved, turn: 'local' };
  data.turnUsage.records.push(token('local'), { ...token(saved.turn, 'later'), timestamp: 25 });
  const { job: entry } = projectWork(data);
  assert.equal(entry.attempts[0].usage.completeThrough, 25);
  const report = observeWorkRecords(batch(entry));
  assert.ok(report.usage.reasons.includes('outside_coverage'));
  assert.equal(report.usage.observed, null);
});

test('repeating a blocked copy alone cannot resolve a position conflict', () => {
  const old = record([item(1, null)], targetId, true);
  const conflict = structuredClone(old);
  conflict.result.findingSummary.items[0].finding.cause = 'other';
  const pending = review(old, conflict);
  assert.equal(pending.observed.items[0].source, null);
  assert.deepEqual(review(old, conflict, conflict), pending);
});

test('an unknown local window still binds its known attempt and start', () => {
  const local = { ...saved, attemptId: 'manual', started: 10 };
  const project = override => projectWork({ versions: [
    { targetId, local }, { targetId, local: { ...local, ...override } },
  ] });
  assert.equal(project({}).snapshot.turns.length, 1);
  for (const conflict of [{ attemptId: 'other' }, { turn: 'other' }, { started: 11 }, { session: 'other' }, { model: 'gpt-6.2-astra' }])
    assert.throws(() => project(conflict), /conflicting/);
});

test('a position corrected by PR-D can be resolved while another item remains pending', () => {
  const old = record([item(1, null)], targetId, true);
  const clash = structuredClone(old);
  clash.result.findingSummary.items[0].finding.cause = 'other';
  const partial = record([item(1, 'refute'), item(2, null)], targetId, true);
  const result = review(old, clash, partial);
  assert.equal(result.last.outcome, 'blocked');
  assert.equal(result.observed.pending, 1);
  assert.equal(result.observed.actions.refute, 1);
  assert.equal(result.observed.items[0].source, source);
});

test('regular checks and E1 metrics count copies once and distinguish actual executions', () => {
  const first = { targetId, version: 1, qa: saved, regular: { targetId, started: 10, ended: 20 } };
  const other = { targetId, version: 2, regular: { targetId, started: 20, ended: 30 } };
  const versions = [first, structuredClone(first), other];
  const metrics = { versions: 2, checks: [{ version: 1, nodeSeconds: 1 }, { version: 2, nodeSeconds: 2 }],
    roles: { qa1: { seconds: 3 } } };
  assert.equal(projectWork({ versions }).snapshot.checks.length, 2);
  const result = projectWork({ versions, metrics }).snapshot;
  assert.equal(result.formalVersions, 1);
  assert.deepEqual(result.checks.map(r => r.nodeSeconds), [1, 2]);
  assert.equal(result.turns.length, 1);
  versions[1].regular.started++;
  assert.throws(() => projectWork({ versions, metrics }), /conflicting/);
});

test('partial execution settings and open windows still participate in binding checks', () => {
  const local = { ...saved, turn: 'local', attemptId: 'manual', started: 10 };
  const oldModel = { verified: true, model: saved.model, effort: 'high', speed: 'standard' };
  const old = { ...job, attempts: [{ id: 'qa', ...oldModel, modelEvidence: sha256(saved.turn) }],
    external: [{ id: 'manual', role: source, targetId, state: 'running', started: 10,
      ...oldModel, modelEvidence: sha256(local.turn) }] };
  for (const field of [{ model: 'gpt-6.2-astra' }, { model: null, speed: 'fast' }, { model: null, effort: 'medium' }]) {
    for (const version of [{ local: { ...local, ...field } }, { qa: { ...saved, ...field } }])
      assert.throws(() => projectWork({ versions: [{ targetId, ...version }] }, old), /conflicting/);
  }
  const data = evidence();
  data.versions[0].local = local;
  data.responses = [{ ...local, workId, scope: 'exclusive', complete: true, records: [token('local')] }];
  const projected = projectWork(data, old);
  assert.equal(projected.job.external[0].state, 'running');
  assert.equal(projected.job.inventoryComplete, false);
  assert.equal(projected.job.external[0].usage, undefined);
  assert.equal(observeWorkRecords(batch(projected.job)).usage.observed, null);
  assert.equal(old.external[0].state, 'running');
});

test('a newly observed unsupported execution setting cannot inherit verified attribution', () => {
  const old = { ...job, attempts: [{ id: 'qa', verified: true, modelEvidence: sha256('receipt'),
    model: saved.model, effort: 'high', speed: 'standard' }] };
  for (const field of ['model', 'effort', 'speed']) {
    const data = evidence();
    data.versions[0].qa[field] = 'private-future-value';
    assert.throws(() => projectWork(data, old), /conflicting/);
    const receipt = { workId, attemptId: 'qa', ...data.versions[0].qa, ...data.turnUsage };
    assert.throws(() => projectWork({ responses: [receipt] }, old), /conflicting/);
    assert.doesNotMatch(JSON.stringify(projectWork({ responses: [receipt] })), /private-/);
  }
  const [trial] = old.attempts;
  trial.model = 'private-future-value';
  assert.throws(() => projectWork(evidence(), old), /conflicting/);
});

test('a zero result cannot be transferred between two different PR heads', () => {
  const entry = record([]);
  entry.input.reviews = { head: 'a'.repeat(40) };
  entry.result.findingSummary.head = entry.input.reviews.head;
  assert.equal(review(entry).last.latest, 0);
  entry.input.reviews.head = 'b'.repeat(40);
  assert.throws(() => review(entry), /conflicting/);
});

test('open local trials retain existing partial coverage and its exact cutoff', () => {
  const local = { ...saved, turn: 'local', attemptId: 'manual', started: 10 };
  for (const complete of [true, false]) {
    const usage = { source: 'codex-turn', mode: 'events', scope: 'exclusive', complete, completeThrough: 30,
      rows: [{ id: sha256('x'), at: 20, counts: { input: 10, output: 2 } }] };
    const original = { ...job, ledger: { workId, start: 1, attempts: [] }, inventoryComplete: true,
      external: [{ id: 'manual', role: source, state: 'running', targetId, started: 10, observedThrough: 30, usage }] };
    const checked = { project, workId, verified: true, versions: [{ targetId, local }] };
    const period = { start: 10, end: 30 };
    const params = { ...batch(original), inventoryComplete: true, period };
    const { input } = projectWorkBatch(params, [{ job: original, checked }]);
    const observed = observeWorkRecords(input);
    assert.deepEqual(observed.usage, observeWorkRecords(params).usage);
    assert.equal(observed.usage.observed.total, 12);
    assert.equal(observed.usage.total?.total ?? null, complete ? 12 : null);
    assert.equal(observeWorkRecords({ ...input, period: { ...period, end: 32 } }).usage.total, null);
  }
});

test('known endpoints before work start are invalid even without the other endpoint', () => {
  for (const window of [{ started: 0 }, { ended: 0 }, { started: 0, ended: 20 }])
    assert.throws(() => projectWork({ versions: [{ targetId, local: { ...saved, ...window } }] }), /conflicting/);
});

test('usage cutoffs cannot replace a missing execution window, including other copies', () => {
  const response = token('local');
  const usage = { scope: 'exclusive', complete: true, completeThrough: 30, records: [response] };
  const local = { ...saved, turn: 'local', attemptId: 'manual', started: 10 };
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10 };
  for (const original of [external, { ...external, usage: { scope: 'exclusive', complete: true, completeThrough: 30, mode: 'events', source: 'codex-turn',
    rows: [{ id: sha256(response.payload.response_id), at: 20, counts: { input: 20, output: 4 } }] } }]) {
    const data = evidence();
    data.versions[0].local = { ...local, responses: usage };
    const projected = projectWork(data, { ...job, external: [original] });
    assert.ok(projected.snapshot.issues.includes('external-window-unavailable'));
    assert.equal(projected.job.external[0].usage, undefined);
    assert.equal(observeWorkRecords(batch(projected.job)).usage.observed, null);
    const known = projectWork(data, { ...job, external: [{ ...original, observedThrough: 30 }] });
    assert.ok(!known.snapshot.issues.includes('external-window-unavailable'));
    assert.equal(known.job.external[0].usage.completeThrough, 30);
  }
});

test('completion alone cannot upgrade legacy open event coverage, even for empty rows', () => {
  for (const rows of [[], [{ id: sha256('x'), at: 20, counts: { input: 10, output: 2 } }]]) {
    const usage = { source: 'codex-turn', mode: 'events', scope: 'exclusive', complete: true, rows };
    const external = { id: 'manual', role: source, state: 'running', targetId, started: 10, usage };
    const original = { ...job, ledger: { ...job.ledger, attempts: [] }, inventoryComplete: true, external: [external] };
    const local = { ...saved, attemptId: 'manual', exit: 0, started: 10, ended: 30 };
    const complete = () => projectWork({ versions: [{ targetId, local }] }, original).job;
    const measure = () => observeWorkRecords({ ...batch(complete()), inventoryComplete: true }).usage;
    assert.equal(complete().external[0].state, 'completed');
    assert.equal(measure().total, null);
    assert.equal(usage.complete, true);
    usage.completeThrough = 30;
    assert.equal(measure().total.total, rows.length * 12);
  }
});

test('confirmed settings from all inputs agree before attribution, even if the model is missing', () => {
  const known = { ...saved, speed: 'standard', ...evidence().turnUsage, workId, attemptId: 'qa' };
  const partial = { ...known, model: null, effort: 'medium', speed: 'fast' };
  for (const [a, b] of [[known, partial], [partial, known]]) {
    assert.throws(() => projectWork({ responses: [a, b] }), /conflicting/);
    assert.throws(() => projectWork({ versions: [{ targetId, qa: a }], responses: [b] }), /conflicting/);
    const same = { ...known, model: null };
    const read = responses => projectWork({ responses }).job;
    assert.deepEqual(read([known, same]), read([same, known]));
  }
});

test('a confirmed correction in the original response does not require a saved intermediate gate', () => {
  const corrected = location => {
    const qa = item(1, 'refute');
    Object.assign(qa.finding, { source: role, attemptId: trial.id, severity: 'major', location, condition: 'case' });
    const entry = record([qa]);
    Object.assign(entry.result.findingSummary.bySource, { [role]: 1, [source]: 0 });
    entry.input.findingDispositions = [{ finding: qa.finding, action: qa.action, status: qa.status }];
    return entry;
  };
  const first = corrected('before'), last = corrected('after');
  const result = review(first, last);
  assert.equal(result.observed.distinct, 1);
  assert.equal(result.observed.actions.refute, 1);
  assert.equal(review(first, last, last).observed.distinct, 1);
});

test('old open events and fresh verified coverage stay distinct across all three inputs', () => {
  const usage = { source: 'codex-turn', mode: 'events', scope: 'exclusive', complete: true,
    rows: [{ id: sha256('private-response'), at: 20, counts: { input: 20, output: 4 } }] };
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10, usage };
  const jobWith = { ...job, ledger: { ...job.ledger, attempts: [] }, inventoryComplete: true, external: [external] };
  const local = { ...saved, attemptId: 'manual', exit: 0, started: 10, ended: 30 };
  const turnUsage = evidence().turnUsage;
  for (const data of [
    { versions: [{ targetId, local: { ...local, responses: turnUsage } }] },
    { versions: [{ targetId, local }], turnUsage },
    { versions: [{ targetId, local }], responses: [{ ...local, ...turnUsage, workId }] },
  ]) {
    const result = projectWork(data, jobWith);
    assert.equal(observeWorkRecords({ ...batch(result.job), inventoryComplete: true }).usage.total.total, 24);
    assert.deepEqual(projectWork(data, JSON.parse(JSON.stringify(result.job))), result);
  }
});

test('known elapsed time is preserved for open local trials even without any usage', () => {
  const local = { ...saved, attemptId: 'manual' };
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10, observedThrough: 60 };
  const original = { ...job, inventoryComplete: true, external: [external] };
  const params = { ...batch(original), period: { start: 30, end: 50 }, inventoryComplete: true };
  const checked = { project, workId, verified: true, versions: [{ targetId, local }] };
  const { input } = projectWorkBatch(params, [{ job: original, checked }]);
  const report = observeWorkRecords(input);
  assert.equal(report.stages[source].elapsedInPeriodMs, 20);
  assert.equal(report.usage.total, null);
});

test('terminal local trials keep their outcome when a matching turn provides usage', () => {
  for (const state of ['completed', 'failed', 'stopped']) {
    const external = { id: 'manual', role: source, state, targetId, started: 10, ended: 30 };
    const local = { ...saved, attemptId: 'manual' };
    const read = () => projectWork({ versions: [{ targetId, local }], turnUsage: evidence().turnUsage },
      { ...job, external: [external] });
    assert.equal(read().job.external[0].state, state);
    assert.equal(observeWorkRecords(batch(read().job)).usage.observed.total, 24);
    local.state = state;
    assert.equal(read().job.external[0].state, state);
    local.state = state === 'failed' ? 'completed' : 'failed';
    assert.throws(read, /conflicting/);
  }
});

test('local end timestamps alone cannot confirm acceptance and nonzero exits remain failures', () => {
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10 };
  for (const old of [[], [external]]) {
    const original = { ...job, ledger: { ...job.ledger, attempts: [] }, external: old };
    const local = { ...saved, attemptId: 'manual', started: 10, ended: 30 };
    const read = () => projectWork({ versions: [{ targetId, local }], acceptance: evidence().acceptance }, original);
    const report = () => observeWorkRecords(batch(read().job));
    const repeated = projectWork({ versions: [{ targetId, local }, { targetId, local }],
      acceptance: evidence().acceptance }, original);
    assert.deepEqual(repeated, read());
    assert.equal(report().works[0].outcome, 'acceptance-unconfirmed');
    assert.ok(read().snapshot.issues.includes('external-outcome-unavailable'));
    local.exit = 1;
    assert.equal(report().stages[source].failed, 1);
    assert.equal(report().works[0].outcome, 'acceptance-unconfirmed');
    local.state = 'completed';
    assert.throws(read, /conflicting/);
    local.exit = 0;
    assert.equal(report().works[0].outcome, 'accepted');
  }
});

test('old cumulative intervals still constrain overlapping claims with no elapsed time observation', () => {
  const counter = (from, to) => ({ source: 'codex-counter', mode: 'cumulative', scope: 'exclusive', complete: true,
    rows: [{ id: sha256(String(from)), from, to, sameGeneration: true,
      before: { input: 0, output: 0 }, after: { input: 10, output: 2 } }] });
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10, usage: counter(10, 30) };
  const original = { ...job, external: [external], attempts: [{ id: 'qa', usage: counter(15, 25) }] };
  const local = { ...saved, attemptId: 'manual', started: 10 };
  const read = () => observeWorkRecords(batch(projectWork({ versions: [{ targetId, local }] }, original).job));
  const frames = projectWorkBatch({ inventoryComplete: true, comparison: { inventoryComplete: true } },
    [{ job: { ...original, inventoryComplete: true }, checked: { verified: true, project, workId, versions: [{ targetId, local }] } }]);
  assert.ok(frames.snapshots[0].issues.includes('external-window-unavailable'));
  assert.equal(frames.input.jobs[0].inventoryComplete, false);
  assert.equal(frames.input.inventoryComplete, false);
  assert.equal(frames.input.comparison.inventoryComplete, false);
  assert.ok(read().usage.reasons.includes('overlap'));
  assert.equal(read().usage.observed, null);
  original.attempts[0].usage = counter(40, 50);
  assert.deepEqual(read().usage.observed, observeWorkRecords(batch(original)).usage.observed);
});

test('a corrected severity requires the matching confirmed disposition', () => {
  const old = record([item(1, 'refute')]);
  const next = structuredClone(old);
  const row = next.result.findingSummary.items[0];
  row.finding.severity = 'P3';
  assert.throws(() => review(old, next), /conflicting/);
  next.input.findingDispositions = [{ finding: row.finding, action: row.action, status: row.status }];
  assert.equal(review(old, next).observed.actions.refute, 1);
});

test('new full verification supplements identical old rows without merging different sources or cutoffs', () => {
  const usage = { source: 'codex-turn', mode: 'events', scope: 'exclusive', complete: false,
    rows: [{ id: sha256('private-response'), at: 20, counts: { input: 20, output: 4 } }] };
  const local = { ...saved, attemptId: 'manual', exit: 0, started: 10, ended: 30 };
  const external = { id: local.attemptId, role: source, state: 'running', targetId, started: 10, usage };
  const original = { ...job, ledger: { ...job.ledger, attempts: [] }, inventoryComplete: true, external: [external] };
  const read = turnUsage => projectWork({ versions: [{ targetId, local }], turnUsage }, original).job;
  const turnUsage = evidence().turnUsage;
  assert.equal(read().external[0].usage.complete, false);
  assert.equal(observeWorkRecords({ ...batch(read(turnUsage)), inventoryComplete: true }).usage.total.total, 24);
  assert.equal(usage.complete, false);
  for (const change of [{ completeThrough: 30 }, { scope: 'unknown' }, { records: [token(saved.turn, 'changed')] }])
    assert.throws(() => read({ ...turnUsage, ...change }), /conflicting/);
});

test('a new partial copy does not conflict with missing coverage in the old open event list', () => {
  const usage = { source: 'codex-turn', mode: 'events', scope: 'exclusive', complete: true,
    rows: [{ id: sha256('private-response'), at: 20, counts: { input: 20, output: 4 } }] };
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10, usage };
  const original = { ...job, ledger: { ...job.ledger, attempts: [] }, inventoryComplete: true, external: [external] };
  const local = { ...saved, attemptId: 'manual', exit: 0, started: 10, ended: 30 };
  const data = { versions: [{ targetId, local }], turnUsage: { ...evidence().turnUsage, complete: false } };
  const projected = projectWork(data, original);
  const report = observeWorkRecords({ ...batch(projected.job), inventoryComplete: true });
  assert.equal(report.usage.observed.total, 24);
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.byModel[saved.model].observed.total, 24);
  assert.deepEqual(projectWork(data, projected.job), projected);
  assert.equal(usage.complete, true);
});

test('one turn cannot relabel an existing counter without evidence for the full trial', () => {
  const usage = { source: 'codex-counter', mode: 'cumulative', scope: 'exclusive', complete: true,
    rows: [{ id: sha256('counter'), from: 10, to: 80, sameGeneration: true,
      before: { input: 0, output: 0 }, after: { input: 10, output: 2 } }] };
  const original = { ...job, attempts: [{ id: trial.id, usage }] };
  const read = () => observeWorkRecords(batch(projectWork({ versions: [{ targetId, qa: saved }] }, original).job));
  assert.equal(read().usage.byModel.unknown.observed.total, 12);
  Object.assign(original.attempts[0], { verified: true, modelEvidence: sha256('full'), model: saved.model });
  assert.equal(read().usage.byModel[saved.model].observed.total, 12);
  assert.equal(read().works[0].trials[0].effort, null);
});

test('one confirmed copy suffices for the same set in either order, not for different sets', () => {
  const full = { ...saved, attemptId: trial.id, workId, ...evidence().turnUsage };
  const partial = { ...full, complete: false };
  const read = (responses, initial = job) => projectWork({ responses }, initial).job;
  const expected = read([full]);
  for (const rows of [[partial, full], [full, partial]]) {
    assert.deepEqual(read(rows), expected);
    assert.deepEqual(read([rows[1]], read([rows[0]])), expected);
  }
  assert.throws(() => read([{ ...partial, records: [] }], expected), /conflicting/);
});

test('an empty Codex turn on CI is never a confirmed non-AI check', () => {
  const ci = { id: 'build', role: 'ci', state: 'completed', started: 10, ended: 30, targetId };
  const original = { ...job, ledger: { ...job.ledger, attempts: [] }, external: [ci] };
  for (const model of [undefined, 'private-model', saved.model]) {
    const receipt = { ...saved, model, workId, attemptId: ci.id, records: [], complete: true, scope: 'exclusive' };
    const projected = projectWork({ responses: [receipt] }, original);
    const result = observeWorkRecords(batch(JSON.parse(JSON.stringify(projected.job))));
    assert.equal(result.usage.byModel['non-ai-ci'], undefined);
    assert.equal(result.usage.byModel[model === saved.model ? model : 'unknown'].observed.total, 0);
  }
});

test('a successful process with incomplete review keeps the usage and the inspection diagnostic', () => {
  const local = { ...saved, started: 10, ended: 30, exit: 0, readOk: true, complete: false };
  const result = projectWork({ versions: [{ targetId, local }], turnUsage: evidence().turnUsage });
  assert.ok(result.snapshot.issues.includes('inspection-incomplete'));
  assert.equal(observeWorkRecords(batch(result.job)).usage.observed.total, 24);
});

test('projected turn bindings survive JSON independently of legacy model evidence, even for empty turns', () => {
  const responses = { records: [], scope: 'exclusive', complete: true };
  const data = (turn, direct) => {
    const qa = { ...saved, attemptId: trial.id, turn };
    return direct ? { responses: [{ ...qa, workId, ...responses }] } : { versions: [{ targetId, qa: { ...qa, responses } }] };
  };
  const old = { ...job, attempts: [{ id: 'qa', verified: true, modelEvidence: sha256('other'), model: saved.model }] };
  for (const direct of [false, true]) {
    const stored = JSON.parse(JSON.stringify(projectWork(data('first', direct), old).job));
    assert.equal(stored.attempts[0].modelEvidence, sha256('other'));
    for (const via of [false, true]) {
      const again = projectWork(data('first', via), stored);
      assert.deepEqual(observeWorkRecords(batch(again.job)), observeWorkRecords(batch(stored)));
      assert.throws(() => projectWork(data('second', via), stored), /conflicting/);
    }
    const change = data('first', true);
    change.responses[0].session = 'other-session';
    assert.throws(() => projectWork(change, stored), /conflicting/);
  }
  const local = { ...saved, started: 10, ended: 30, attemptId: 'manual', exit: 0, responses };
  const read = original => projectWork({ versions: [{ targetId, local }] }, original);
  const stored = JSON.parse(JSON.stringify(read().job));
  assert.equal(read(stored).job.external.length, 1);
  local.turn = 'second';
  assert.throws(() => read(stored), /conflicting/);
});

test('unavailable times for distinct local turns never make them candidates for one another', () => {
  const data = evidence();
  for (const turn of ['first', 'second']) {
    data.versions.push({ targetId, local: { ...saved, turn } });
    data.turnUsage.records.push(token(turn, turn));
  }
  const result = projectWork(data);
  assert.equal(result.snapshot.turns.length, 3);
  assert.equal(result.snapshot.turns.filter(row => row.trial === null).length, 2);
  assert.equal(result.snapshot.formalVersions, 1);
  assert.equal(observeWorkRecords(batch(result.job)).usage.observed.total, 24);
  for (const { local } of data.versions.slice(1)) Object.assign(local, { started: 10, ended: 30, exit: 0 });
  const done = projectWork(data);
  assert.equal(done.job.external.length, 2);
  assert.deepEqual(projectWork(data, done.job), done);
});

test('invalid local identifiers and saved bindings are checked before excluding unlocated turns', () => {
  const from = projectWork(evidence()).job;
  for (const local of [
    { ...saved, turn: 'other', attemptId: 'invalid/id' },
    { ...saved, attemptId: 'another' },
  ]) {
    for (const window of [{ started: 10 }, { started: 10, ended: 30, exit: 0 }])
      assert.throws(() => projectWork({ versions: [{ targetId, local: { ...local, ...window } }] }, from), /conflicting/);
  }
  const other = { ...saved, turn: 'other', attemptId: 'another' };
  assert.ok(projectWork({ versions: [{ targetId, local: other }] }, from).snapshot.issues.includes('external-window-unavailable'));
});

test('a regular test failure on a verified target is observable before the first handoff', () => {
  const original = { ...job, ledger: { ...job.ledger, attempts: [] } };
  const versions = [{ targetId, regular: { targetId, started: 10, ended: 20 } }];
  const quality = { workId, targetId, requiredChecks: 'failed' };
  const data = projectWork({ versions, quality }, original);
  assert.equal(data.job.quality.requiredChecks, 'failed');
  assert.equal(data.job.acceptedAt, undefined);
  assert.throws(() => projectWork({ versions, quality: { ...quality, targetId: prior } }, original), /conflicting/);
});

test('older target rechecks do not replace the latest result or undo an explicit missing result', () => {
  const versions = [{ targetId: prior }, { targetId }];
  const read = (...reviews) => projectWork({ versions, reviews }).snapshot.review;
  const legacy = id => ({ targetId: id, localFindingCount: 3, decision: { findingSummary: { total: 0 } } });
  for (const old of [record([], prior), legacy(prior)]) {
    for (const current of [record([]), legacy(targetId), record([item(1, null)], targetId, true)]) {
      const expected = read(old, current);
      assert.deepEqual(read(old, current, old), expected);
      assert.equal(read(current, { targetId, result: null }, old).last, null);
      assert.deepEqual(read(old, { targetId, result: null }, current, old).last, expected.last);
    }
  }
});

test('legacy results with no finding summary retain only confirmed local evidence', () => {
  const entry = { targetId, decision: { status: 'unknown' }, localFindingCount: 3 };
  const observed = () => review(entry).last.observed;
  assert.deepEqual(observed(), { roles: null, local: 3, localActions: null });
  entry.localDecisions = ['refute', 'defer', 'defer'].map((action, i) =>
    ({ targetId, number: i + 1, action, turn: 'session', confirmed: true, status: 'non-blocking' }));
  assert.equal(observed().localActions.defer, 2);
  delete entry.localFindingCount;
  assert.equal(observed().local, null);
  assert.equal(observed().localActions.refute, 1);
  assert.equal(review(entry).observed, null);
  entry.localDecisions[1].targetId = prior;
  assert.throws(observed, /conflicting/);
});

test('all saved targets are checked and older copies cannot undo a newer confirmed resolution', () => {
  const pending = item(1, null);
  pending.finding.targetId = prior;
  const first = record([pending], prior, true);
  const last = record([item(1, 'fix', true)]);
  const versions = [{ targetId: prior }, { targetId }];
  const read = reviews => projectWork({ versions, reviews }).snapshot.review;
  const result = read([first, last]);
  assert.equal(result.observed.actions.fix, 1);
  for (const order of [[last, first], [first, last, structuredClone(first)]]) {
    assert.deepEqual(read(order), result);
    assert.throws(() => projectWork({ versions: [{ targetId }], reviews: order }), /conflicting/);
  }
});

test('partial token components cannot exceed the recorded total, including E1 metrics', () => {
  for (const usage of [{ input_tokens: 7 }, { output_tokens: 7 },
    { cached_input_tokens: 3, reasoning_output_tokens: 4 }]) {
    const data = evidence();
    data.versions[0].version = 1;
    const tokens = { ...usage, total_tokens: 6 };
    data.turnUsage.records = [token()];
    data.turnUsage.records[0].payload.usage = tokens;
    const metrics = { versions: 1, checks: [{ version: 1, nodeSeconds: 1 }],
      roles: { qa1: { seconds: 1, tokens } } };
    const measured = () => projectWork({ versions: data.versions, metrics }).snapshot.turns[0].measured;
    assert.throws(() => projectWork(data), /conflicting/);
    assert.throws(measured, /conflicting/);
    tokens.total_tokens = 9;
    assert.equal(measured().output, usage.output_tokens ?? null);
    assert.equal(observeWorkRecords(batch(projectWork(data).job)).usage.total, null);
  }
});

test('returning to a previous target preserves inspection order without assuming a missing result', () => {
  const pending = item(1, null);
  pending.finding.targetId = prior;
  const first = record([pending], prior, true);
  const second = record([item(1, 'fix', true)]);
  const versions = [{ targetId: prior }, { targetId }, { targetId: prior }];
  const read = (...reviews) => projectWork({ versions, reviews }).snapshot;
  const expected = read(first, second);
  assert.equal(expected.formalVersions, 2);
  assert.equal(expected.review.last, null);
  assert.equal(expected.review.lastAvailable.outcome, 'justified');
  assert.equal(expected.review.observed.actions.fix, 1);
  assert.deepEqual(read(first, second, { targetId: prior, result: null }), expected);
  assert.equal(read(first).review.last, null);
  const latest = record([], prior);
  assert.equal(read(first, second, latest).review.last.outcome, 'zero');
  assert.equal(read(first, { targetId, result: null }, latest).review.last.outcome, 'zero');
  assert.equal(read(first, second, first).review.observed.pending, 1);
  assert.deepEqual(read(first, second, latest, second), read(first, second, latest));
});

test('one public entry keeps period coverage unknown even with a single selected job', async () => {
  const api = await import('../scripts/lib/work-evidence.mjs');
  assert.deepEqual(Object.keys(api), ['projectWorkBatch']);
  const versions = [{ targetId, local: { ...saved, started: 10 } }];
  const checked = { project, workId, verified: true, versions };
  const { input } = projectWorkBatch({ ...batch(job), inventoryComplete: true }, [{ job, checked }]);
  assert.equal(input.inventoryComplete, false);
  const report = observeWorkRecords(input);
  assert.equal(report.stages['local-review'].inventoryComplete, false);
  assert.equal(report.stages['local-review'].elapsedInPeriodMs, null);
  assert.equal(report.usage.total, null);
});

test('partial E1 checks preserve old regular windows and new measured turns', () => {
  const regular = { targetId: prior, started: 1, ended: 8 };
  const versions = [{ targetId: prior, version: 1, regular }, { targetId, version: 2, qa: saved }];
  const metrics = { versions: 1, checks: [{ version: 2, nodeSeconds: 2 }], roles: { qa2: { seconds: 4 } } };
  const read = () => projectWork({ versions, metrics }).snapshot;
  const result = read();
  assert.ok(result.issues.includes('e1-check-unavailable'));
  assert.deepEqual(result.checks.map(c => [c.regularMs, c.nodeSeconds]), [[7, null], [null, 2]]);
  assert.equal(result.turns[0].seconds, 4);
  delete versions[0].version;
  assert.deepEqual(read(), result);
  metrics.checks.push({ version: 3, nodeSeconds: 5 });
  assert.throws(read, /conflicting/);
});

test('legacy local actions preserve confirmed subsets and reject conflicting numbers', () => {
  const action = { number: 2, action: 'defer', confirmed: true, turn: 'local', targetId, status: 'non-blocking' };
  for (const r of [{}, { decision: { findingSummary: { total: 0 } } }, { result: { findingSummary: { total: 0 } } }]) {
    const read = (...localDecisions) => review({ ...r, targetId, localFindingCount: 3, localDecisions }).last.observed;
    assert.equal(read(action).local, 3);
    assert.equal(read(action).localActions.defer, 1);
    assert.equal(read(action).localUnconfirmed, 2);
    assert.equal(read().localActions, null);
    assert.throws(() => read(action, action), /conflicting/);
    assert.throws(() => read({ ...action, number: 4 }), /conflicting/);
  }
});

test('copies of the same receipt within an inspection cannot reopen an earlier pending decision', () => {
  const pending = record([item(1, null)], targetId, true);
  const closed = record([item(1, 'defer')]);
  const clone = structuredClone(pending);
  const read = (...reviews) => projectWork({ versions: [{ targetId }], reviews }).snapshot.review;
  assert.deepEqual(read(pending, closed, clone), read(pending, closed));
  assert.equal(read(closed, { targetId, result: null }, closed).last.outcome, 'justified');
  clone.input.outstanding = ['new check'];
  assert.equal(read(pending, closed, clone).observed.pending, 1);
});

test('a known end still bounds local usage if the terminal outcome was not collected', () => {
  const local = { ...saved, attemptId: 'manual', started: 10, ended: 30 };
  const old = { id: 'manual', role: source, state: 'running', targetId, started: 10, observedThrough: 20 };
  const read = usage => projectWork({ versions: [{ targetId, local }] }, { ...job, external: [{ ...old, usage }] });
  const counter = to => ({ mode: 'cumulative', source: 'codex-counter', scope: 'exclusive', complete: true,
    rows: [{ id: sha256('meter'), from: 10, to, sameGeneration: true,
      before: { input: 0, output: 0 }, after: { input: 10, output: 2 } }] });
  const events = at => ({ mode: 'events', source: 'codex-turn', scope: 'exclusive', complete: false,
    rows: [{ id: sha256('response'), at, counts: { input: 10, output: 2 } }] });
  for (const usage of [counter(35), events(30), events(35)]) assert.throws(() => read(usage), /conflicting/);
  for (const usage of [counter(30), events(29)])
    assert.ok(read(usage).snapshot.issues.includes('external-outcome-unavailable'));
});

test('retrieving copies of missing reports does not undo recovery in the same inspection', () => {
  for (const result of [null, { status: 'unknown' }]) {
    const old = { targetId, result, rawRef: 'earlier' };
    const known = record([]);
    assert.deepEqual(review(old, known, structuredClone(old)), review(old, known));
    assert.equal(review(old, known, { ...old, rawRef: 'later' }).last, null);
    assert.equal(review(old, known, { ...old, rawRef: 'later' }, known).last.latest, 0);
  }
});

test('a late copy of the second visit does not move the first sighting before its original report', () => {
  const versions = [targetId, prior, targetId, sha256('end')].map(targetId => ({ targetId }));
  const first = item(1, null);
  first.finding.targetId = prior;
  const fixed = record([item(1, 'fix', true)]);
  const list = [record([]), record([first], prior, true), fixed, record([], versions[3].targetId)];
  const read = () => projectWork({ versions, reviews: list }).snapshot.review;
  const expected = read();
  assert.equal(expected.observed.items[0].firstSeenCarried, false);
  list.push(structuredClone(fixed));
  assert.deepEqual(read(), expected);
});

test('an E1 number supplements a matching regular check in either order', () => {
  const old = { targetId, regular: { targetId, started: 10, ended: 30 } };
  const current = { ...old, version: 1 };
  const metrics = { versions: 1, checks: [{ version: 1, nodeSeconds: 0.01 }], roles: {} };
  const read = (...versions) => projectWork({ versions, metrics }).snapshot;
  assert.deepEqual(read(old, current), read(current));
  assert.deepEqual(read(current, old), read(current));
  assert.equal(read({ targetId, regular: { ...old.regular, started: 9 } }, current).checks.length, 2);
  assert.throws(() => read(current, { ...old, version: 2 }), /conflicting/);
});

test('partial cumulative readings retain absent endpoints and respect every known boundary', () => {
  const local = { ...saved, attemptId: 'manual', ended: 30 };
  const usage = { mode: 'cumulative', source: 'codex-counter', scope: 'exclusive', complete: false };
  const external = [{ id: 'manual', role: source, state: 'running', targetId, started: 10, usage }];
  const read = row => {
    usage.rows = [row];
    return observeWorkRecords(batch(projectWork({ versions: [{ targetId, local }] }, { ...job, external }).job));
  };
  const reading = { id: sha256('point'), from: 25, before: { input: 10, output: 2 } };
  assert.deepEqual(read(reading), read({ ...reading, to: null }));
  assert.ok(read(null).usage.reasons.includes('invalid_row'));
  for (const at of [9, 31]) {
    for (const row of [{ ...reading, from: at }, { ...reading, from: at, to: null },
      { id: reading.id, to: at, after: reading.before }]) assert.throws(() => read(row), /conflicting/);
  }
});

test('a single known local boundary distinguishes contradictions from incomplete windows', () => {
  for (const [window, at] of [[{ started: 15 }, 14], [{ ended: 25 }, 26]]) {
    const local = { ...saved, ...window };
    const row = token();
    const read = () => projectWork({ versions: [{ targetId, local }], turnUsage: { records: [row] } });
    assert.ok(read().snapshot.issues.includes('external-window-unavailable'));
    row.timestamp = at;
    assert.throws(read, /conflicting/);
  }
});

test('a repeated unavailable receipt without a target keeps the later confirmed review', () => {
  for (const missing of [null, { result: null, rawRef: 'failed' }]) {
    const found = record([]);
    assert.deepEqual(review(missing, found, structuredClone(missing)), review(missing, found));
    assert.equal(review(missing, found, { result: null, rawRef: 'next' }).last, null);
  }
});

test('a projection requires a selected job even for a previously complete inventory', () => {
  assert.throws(() => projectWorkBatch({ inventoryComplete: true }, []), /conflicting/);
});

test('a failed review retrieval cannot inherit an old target from leftover tests', () => {
  const versions = [{ targetId: prior }, { targetId }];
  const oldTests = [{ targetId: prior }];
  for (const missing of [{ result: null, tests: oldTests }, { input: { tests: oldTests }, result: {} }]) {
    const read = () => projectWork({ versions, reviews: [record([]), missing] }).snapshot.review;
    assert.equal(read().last, null);
    assert.equal(read().lastAvailable.outcome, 'zero');
    missing.targetId = prior;
    assert.equal(read().last.outcome, 'zero');
  }
});

test('a known outcome without an end preserves the observed running interval but holds coverage', () => {
  const external = [{ id: 'before', targetId, role: source, state: 'running', started: 10, observedThrough: 25 }];
  const local = { ...saved, attemptId: 'before' };
  const checked = { verified: true, project, workId, versions: [{ targetId, local }] };
  const read = () => projectWorkBatch({ ...batch(job), inventoryComplete: true },
    [{ job: { ...job, external, inventoryComplete: true }, checked }]);
  assert.equal(read().input.inventoryComplete, true);
  checked.versions[0].local = { ...local, ended: 30 };
  assert.equal(read().input.inventoryComplete, false);
  assert.ok(read().snapshots[0].issues.includes('external-outcome-unavailable'));
  for (const end of [{ exit: 1 }, { exit: 0 }, { state: 'stopped' }]) {
    checked.versions[0].local = { ...local, ...end };
    const { input, snapshots: [snapshot] } = read();
    assert.equal(input.inventoryComplete, false);
    assert.equal(input.jobs[0].inventoryComplete, false);
    assert.equal(input.jobs[0].external[0].observedThrough, 25);
    assert.equal(snapshot.turns[0].outcomeWithoutWindow, end.state ?? (end.exit ? 'failed' : 'completed'));
    assert.ok(snapshot.issues.includes('external-window-unavailable'));
    assert.equal(observeWorkRecords(input).stages[source].elapsedInPeriodMs, null);
    checked.versions[0].local.ended = 30;
    assert.equal(read().input.inventoryComplete, true);
  }
});

test('confirmed partial execution settings survive projection without premature attribution', () => {
  const data = evidence();
  Object.assign(data.versions[0].qa, { model: null, effort: 'medium', speed: 'fast' });
  const original = JSON.parse(JSON.stringify(projectWork(data).job));
  const trial = observeWorkRecords(batch(original)).works[0].trials[0];
  assert.equal(trial.model, null);
  assert.equal(trial.effort, null);
  assert.equal(trial.speed, null);
  for (const mismatch of [{ effort: 'high' }, { effort: 'medium', speed: 'standard' }]) {
    data.versions[0].qa = { ...saved, ...mismatch };
    assert.throws(() => projectWork(data, original), /conflicting/);
  }
  data.versions[0].qa = { ...saved, effort: null };
  const updated = observeWorkRecords(batch(projectWork(data, original).job)).works[0].trials[0];
  assert.equal(updated.effort, 'medium');
  assert.equal(updated.speed, 'fast');
});

test('the stored JSON receipt and in-memory finish record share one inspection position', () => {
  const pending = record([item(1, null)], targetId, true);
  pending.input.work.attempts = [{ ...trial, progress: undefined }];
  const confirmed = record([item(1, 'defer')]);
  const stored = JSON.parse(JSON.stringify(pending));
  for (const [first, copy] of [[pending, stored], [stored, pending]]) {
    const expected = review(first, confirmed);
    assert.deepEqual(review(first, confirmed, copy), expected);
    assert.equal(expected.observed.actions.defer, 1);
    assert.equal(review(first, confirmed, { ...copy, rawRef: 'different' }).observed.pending, 1);
  }
});

test('one snapshot per work key with no implicit union of different ledgers or reviews', () => {
  const checked = { ...evidence(), verified: true, project, workId, reviews: [record([item(1, 'defer')])] };
  const selected = { job, checked };
  const read = (...copies) => projectWorkBatch(batch(job), [selected, ...copies]);
  const copy = JSON.parse(JSON.stringify(selected));
  assert.deepEqual(read(copy), read());
  assert.equal(read(copy).snapshots[0].review.observed.distinct, 1);
  copy.checked.reviews = [record([])];
  assert.throws(() => read(copy), /conflicting/);
  copy.checked.reviews = checked.reviews;
  copy.job.ledger.start++;
  assert.throws(() => read(copy), /conflicting/);
});

test('an E1 measurement row repeated for the same version is one observation', () => {
  const row = { version: 1, nodeSeconds: 1, localOverlap: 0 };
  const versions = [{ targetId, version: 1 }];
  const read = (...extra) => projectWork({ versions,
    metrics: { versions: 1, checks: [row, ...extra], roles: {} } }).snapshot;
  assert.deepEqual(read({ ...row }), read());
  for (const changed of [{ nodeSeconds: 0 }, { localOverlap: 1 }, { version: 2 }])
    assert.throws(() => read({ ...row, ...changed }), /conflicting/);
});

test('missing local outcome and missing start are reported independently', () => {
  const local = { ...saved, ended: 30 };
  const read = () => projectWork({ versions: [{ targetId, local }] }).snapshot;
  assert.ok(read().issues.includes('external-outcome-unavailable'));
  assert.ok(read().issues.includes('external-window-unavailable'));
  local.exit = 1;
  assert.ok(!read().issues.includes('external-outcome-unavailable'));
  assert.equal(read().turns[0].outcomeWithoutWindow, 'failed');
  local.started = 10;
  assert.ok(!read().issues.includes('external-window-unavailable'));
});
