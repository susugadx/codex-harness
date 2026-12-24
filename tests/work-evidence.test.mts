import test from 'node:test';
import assert from 'node:assert/strict';
import { runObservation } from './helpers/observation-cli.mjs';
import { ledgerRecord, list } from '../scripts/lib/work-trials.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { observeWorkRecords } from '../scripts/lib/work-observation.mjs';
import { projectWorkBatch } from '../scripts/lib/work-evidence.mjs';
import { type Selection, project, workId, targetId, prior, role, trial, saved, job,
  projectWork, batch, evidence, source, item, record, review } from './helpers/work-evidence-fixture.mts';

test('投影した編集の予約欠測は、仕事が開始した期間から網羅を保留する', () => {
  const original = { ...job, inventoryComplete: true, editCoverage: 'missing' };
  const { input, snapshots } = projectWorkBatch({ schemaVersion: 1, scopeId: sha256('scope'), inventoryComplete: true },
    [{ job: original, checked: { ...evidence(), project, workId, verified: true } }]);
  const during = observeWorkRecords({ ...input, period: { start: 0, end: 100 } });
  assert.equal(during.usage.total, null);
  assert.equal(during.works[0].acceptedLifetimeUsage?.total, null);
  const before = observeWorkRecords({ ...input, period: { start: 0, end: 1 } });
  assert.equal(before.usage.total?.total, 0);
  assert.equal(input.jobs[0].inventoryComplete, false);
  assert.ok(snapshots[0].issues.includes('edit-reservation-unavailable'));
});

test('confirmed turn records feed the actual CLI once, without raw identifiers or answers', () => {
  const selected = projectWork(evidence(), { ...job, inventoryComplete: true });
  assert.doesNotMatch(JSON.stringify(selected), /private-|response_id|thread_id|turn_id/);
  const input = { ...batch(selected.job), inventoryComplete: true };
  const run = runObservation(input, ['--from-work']);
  assert.equal(run.status, 0, run.stderr);
  const report: unknown = JSON.parse(run.stdout);
  const serialized: unknown = JSON.parse(JSON.stringify(observeWorkRecords(input)));
  assert.deepEqual(report, serialized);
  assert.ok(ledgerRecord(report) && ledgerRecord(report.usage) && ledgerRecord(report.usage.total));
  assert.equal(report.usage.total.total, 24);
  assert.equal(report.usage.total.cachedInput, 12);
  assert.ok(list(report.usage.observationKeys));
  assert.equal(report.usage.observationKeys.length, 1);
  assert.ok(list(report.works));
  const work = report.works[0];
  assert.ok(ledgerRecord(work) && list(work.trials) && ledgerRecord(work.trials[0]));
  assert.equal(work.trials[0].key, selected.snapshot.turns[0].trial);
  assert.equal(work.trials[0].model, saved.model);
  assert.equal(work.elapsedThroughAcceptanceMs, 87);
  assert.ok(ledgerRecord(work.acceptedLifetimeUsage) && ledgerRecord(work.acceptedLifetimeUsage.total));
  assert.equal(work.acceptedLifetimeUsage.total.total, 24);
  assert.ok(ledgerRecord(work.evidence));
  assert.equal(work.evidence.regressions, 1);
  assert.equal(work.evidence.reopened, 0);
  assert.equal(work.evidence.incorrectDecisions, null);
  assert.equal(report.usage.total.reasoning, null);
});

test('missing, unverified, unmatched and contradictory records never create an accepted zero', () => {
  const empty = projectWork();
  const before = observeWorkRecords(batch(empty.job));
  assert.equal(before.usage.total, null);
  assert.equal(before.works[0].elapsedThroughAcceptanceMs, null);
  assert.deepEqual(before.intake.issues.map(i => i.reason), ['usage-source-unavailable']);
  assert.equal(empty.snapshot.review.last, null);
  assert.equal(empty.snapshot.formalVersions, null);
  const missing = projectWorkBatch({}, [{ job: { project, workId, ledger: null }, checked: { project, workId, verified: true } }]);
  assert.deepEqual(missing.snapshots[0].issues, ['ledger-unavailable']);
  assert.throws(() => projectWork({ verified: false }), /conflicting/);
  const corruptions: ((data: ReturnType<typeof evidence> & { project?: string; workId?: string }) => void)[] = [
    d => d.project = prior, d => d.workId = 'other', d => d.acceptance.workId = 'other',
    d => d.quality.targetId = prior, d => d.versions[0].qa.targetId = prior,
    d => d.versions[0].qa.verified = false, d => d.versions[0].qa.role = 'harness-reviewer',
    d => d.turnUsage.records[0].payload.thread_id = 'other',
    d => d.turnUsage.records[0].payload.turn_id = 'other',
    d => d.turnUsage.records[0].payload.usage.total_tokens++,
    d => d.turnUsage.records[0].type = 'token_count', d => d.turnUsage.records[0].timestamp = '09:00',
  ];
  for (const corrupt of corruptions) {
    const data = evidence();
    corrupt(data);
    assert.throws(() => projectWork(data), /conflicting/);
  }
  const { turnUsage: { scope, ...turnUsage }, ...rest } = evidence();
  const data = { ...rest, turnUsage };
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
  assert.equal(snapshot.inspections?.length, 2);
  assert.throws(() => projectWork(evidence(), resumed), /conflicting/);
  const data = evidence();
  data.versions[0].qa.attemptId = retry.id;
  assert.equal(projectWork(data, resumed).job.attempts?.[0].id, retry.id);
  for (const previousLedger of [null, { ...job.ledger, start: 0 },
    { ...job.ledger, attempts: [{ ...trial, ended: 79 }] }, resumed.ledger])
    assert.throws(() => projectWork({ previousLedger }), /conflicting/);
});

test('missing output or coverage is distinct from zero and unbound events are rejected', () => {
  const data = evidence();
  data.turnUsage.records.pop();
  const row = data.turnUsage.records[0];
  const { output_tokens, ...usage } = row.payload.usage;
  const partial = { ...data, turnUsage: { ...data.turnUsage, records: [{ ...row, payload: { ...row.payload, usage } }] } };
  const report = observeWorkRecords(batch(projectWork(partial).job));
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observed, null);
  assert.ok(report.usage.reasons.includes('missing_counts'));
  assert.throws(() => projectWork({ ...partial, versions: [] }), /conflicting/);
  assert.throws(() => projectWork({ ...partial, reviews: [record([], prior)] }), /conflicting/);
});

test('reject invalid quality and coverage before writing projected JSON', () => {
  const data = evidence();
  for (const changed of [
    { ...data, turnUsage: { ...data.turnUsage, completeThrough: 'private-value' } },
    { ...data, quality: { ...data.quality, requiredChecks: 'private-value' } },
    { ...data, quality: { ...data.quality, regressions: { invalid: true } } },
  ]) assert.throws(() => projectWork(changed), error => error instanceof Error && !error.message.includes('private-value'));
});

test('check coverage before grouping empty batches and reject malformed usage', () => {
  assert.throws(() => projectWork({ turnUsage: { scope: 'private-value', records: [] } }), /conflicting/);
  const data = evidence();
  const [row, other] = data.turnUsage.records;
  const turnUsage = { ...data.turnUsage, records: [{ ...row, payload: { ...row.payload, usage: 'private-value' } }, other] };
  assert.throws(() => projectWork({ ...data, turnUsage }), /conflicting/);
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

test('a projection requires a selected job even for a previously complete inventory', () => {
  assert.throws(() => projectWorkBatch({ inventoryComplete: true }, []), /conflicting/);
});

test('one snapshot per work key with no implicit union of different ledgers or reviews', () => {
  const checked = { ...evidence(), verified: true, project, workId, reviews: [record([item(1, 'defer')])] };
  const selected = { job, checked };
  const read = (...copies: Selection[]) => projectWorkBatch(batch(job), [selected, ...copies]);
  const copy: unknown = JSON.parse(JSON.stringify(selected));
  assert.deepEqual(copy, selected);
  assert.deepEqual(read(copy), read());
  const [snapshot] = read(copy).snapshots;
  assert.ok('review' in snapshot);
  assert.equal(snapshot.review.observed?.distinct, 1);
  copy.checked.reviews = [record([])];
  assert.throws(() => read(copy), /conflicting/);
  copy.checked.reviews = checked.reviews;
  copy.job.ledger.start++;
  assert.throws(() => read(copy), /conflicting/);
});
