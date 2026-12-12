import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { newWork, reserve, settle } from '../scripts/lib/work.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';

const key = text => createHash('sha256').update(text).digest('hex');
const supportTarget = key('fixed-target');
const cli = fileURLToPath(new URL('../scripts/observe-team.mjs', import.meta.url));
const window = { start: 100, end: 200 };
const counts = (input, cachedInput, output) => ({ input, cachedInput, output, reasoning: null });

function makeRecord(id = 'job-one', input = 100, output = 20, arm = 'A') {
  const work = newWork(id, {}, 100);
  reserve(work, { id: 'parent', role: 'parent', agent: 'team-lead' }, 105);
  settle(work, 'parent', 'completed', 140);
  return { project: key('project-example'), work, measurement: {
    inventoryComplete: true, category: 'product', difficulty: 'bounded', arm,
    acceptedAt: 145, acceptedTarget: supportTarget, match: key(id + '-match'),
    interventions: 0, transcriptions: 0,
    quality: { requiredChecks: 'passed', followupMs: 1000, regressions: 0, reopened: 0,
      incorrectDecisions: 0, severity: 'none' },
    attempts: [{ id: 'parent', verified: true, modelEvidence: key(id + '-turn'),
      model: 'gpt-6.2-sol', effort: arm === 'A' ? 'xhigh' : 'high', speed: 'standard',
      targetId: supportTarget, activeMs: 20, waitingMs: 15,
      usage: { source: 'codex-turn', scope: 'exclusive', mode: 'events', complete: true,
        rows: [{ id: key(id + '-usage'), at: 130, counts: counts(input, Math.floor(input * 0.8), output) }] } }],
  } };
}

function addFailure(record) {
  reserve(record.work, { id: 'worker-try', role: 'worker', agent: 'failed-worker' }, 110);
  settle(record.work, 'worker-try', 'failed', 135);
  record.measurement.attempts.push({
    id: 'worker-try', parent: 'parent', rework: 'reinvestigation', targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
      rows: [{ id: key(record.work.workId + '-worker-usage'), at: 125, counts: counts(20, 0, 10) }] },
  });
}

const input = (records, period = window) => ({ schemaVersion: 1, scopeId: key('all-team'), period, inventoryComplete: true, records });

test('canonical work and event identities make repeated intake idempotent; failure adds to work burden', () => {
  const record = makeRecord();
  assert.equal(observeTeam(input([record])).usage.total.total, 120);
  record.measurement.attempts[0].usage.rows.push(record.measurement.attempts[0].usage.rows[0]);
  const before = observeTeam(input([record]));
  assert.deepEqual(observeTeam(input([record, record])), before);
  assert.equal(before.usage.total.cachedInput, 80);
  assert.equal(before.usage.total.reasoning, null);
  addFailure(record);
  const report = observeTeam(input([record, record]));
  assert.equal(report.usage.total.total, 150);
  assert.equal(report.groups.product.accepted, 1);
  assert.equal(report.groups.product.byDifficulty.bounded.acceptedLifetimeTokens.median, 150);
  assert.equal(report.works[0].elapsedThroughAcceptanceMs, 45);
  assert.equal(report.works[0].stages.parent.elapsedInPeriodMs, 35);
  assert.equal(report.works[0].stages.parent.activeMs, 20);
  assert.equal(report.works[0].stages.parent.waitingMs, 15);
  assert.equal(report.works[0].stages.worker.elapsedInPeriodMs, 25);
  assert.equal(report.works[0].stages.worker.failed, 1);
  assert.equal(report.usage.byModel.unknown.total.total, 30);
  assert.equal(report.works[0].trials[1].parent, report.works[0].trials[0].key);
});

test('partial and inclusive observations, old records and failure-only periods retain missing evidence', () => {
  const record = makeRecord();
  addFailure(record);
  record.measurement.attempts[0].usage.scope = 'inclusive';
  record.measurement.acceptedAt = null;
  const partial = observeTeam(input([record]));
  assert.equal(partial.usage.total, null);
  assert.equal(partial.usage.observed.total, 30);
  assert.ok(partial.usage.reasons.includes('non_exclusive'));
  assert.equal(partial.groups.product.accepted, 0);
  assert.equal(partial.groups.product.byDifficulty.bounded.acceptedLifetimeTokens.median, null);
  const legacy = observeTeam(input([{ project: record.project, work: record.work }]));
  assert.equal(legacy.groups.unknown.byOutcome.unknown.works, 1);
  assert.equal(legacy.usage.total, null);
  assert.equal(legacy.usage.observed, null);
  assert.equal(legacy.stages.worker.failed, 1);
  record.measurement.attempts[0].usage.scope = 'exclusive';
  const failureOnly = observeTeam(input([record], { start: 110, end: 130 }));
  assert.equal(failureOnly.usage.total.total, 30);
  assert.equal(failureOnly.groups.product.byDifficulty.bounded.acceptedLifetimeTokens.median, null);
});

test('calendar periods use original cumulative intervals and count acceptance only in its own period', () => {
  const record = makeRecord();
  record.measurement.attempts[0].usage = { source: 'codex-counter', scope: 'exclusive',
    mode: 'cumulative', complete: true, rows: [
      { id: key('counter'), from: 105, to: 140, sameGeneration: true,
        before: counts(90, 70, 10), after: counts(190, 150, 30) },
    ] };
  const day1 = observeTeam(input([record], { start: 100, end: 120 }));
  const day2 = observeTeam(input([record], { start: 120, end: 200 }));
  assert.equal(day1.usage.total, null);
  assert.equal(day1.usage.observed, null);
  assert.equal(day2.usage.total, null);
  assert.equal(day1.groups.product.accepted, 0);
  assert.equal(day2.groups.product.accepted, 1);
  assert.equal(day2.groups.product.byDifficulty.bounded.acceptedLifetimeTokens.median, 120);
  assert.equal(day2.stages.parent.starts, 0);
  assert.equal(day2.stages.parent.activeMs, null);
  assert.equal(observeTeam(input([record])).usage.total.total, 120);
});

test('retaining incomplete inventories and globally reused sources prevents double counting', () => {
  const first = makeRecord();
  const second = makeRecord('job-two');
  second.measurement.attempts[0].usage.rows = first.measurement.attempts[0].usage.rows;
  const duplicateSource = observeTeam(input([first, second]));
  assert.equal(duplicateSource.usage.total, null);
  assert.equal(duplicateSource.usage.observed, null);
  assert.ok(duplicateSource.usage.reasons.includes('conflicting_id'));
  const coverage = observeTeam({ ...input([first]), inventoryComplete: false });
  assert.equal(coverage.usage.total, null);
  assert.equal(coverage.usage.byModel['gpt-6.2-sol'].total, null);
  assert.equal(coverage.usage.observed.total, 120);
});

const plan = { base: 'A', candidate: 'B', minPairs: 2, followupMs: 1000 };
function matched() {
  const pairs = [
    makeRecord('a-1', 80, 20), makeRecord('b-1', 56, 14, 'B'),
    makeRecord('a-2', 80, 20), makeRecord('b-2', 56, 14, 'B'),
  ];
  pairs[1].measurement.match = pairs[0].measurement.match;
  for (const record of pairs.slice(2)) record.measurement.match = key('match-two');
  return pairs;
}

test('matched comparison separates raw token arithmetic, quality, and one candidate', () => {
  const records = matched();
  const result = observeTeam({ ...input(records), comparison: plan });
  assert.equal(result.comparison.matched, 2);
  assert.equal(result.comparison.overall.reduction, 0.3);
  assert.equal(result.comparison.quality, 'maintained');
  assert.equal(result.candidate, null);
  records[1].measurement.interventions = 1;
  const worse = observeTeam({ ...input(records), comparison: plan });
  assert.equal(worse.comparison.quality, 'worsened');
  assert.equal(worse.candidate.evidence.length, 3);
  assert.deepEqual(observeTeam({ ...input(records.toReversed()), comparison: plan }), worse);
});

test('zero baseline, short follow-up, differing speed and small samples stay distinguishable', () => {
  const records = matched();
  records[0].measurement.quality.followupMs = null;
  for (const index of [0, 2]) records[index].measurement.attempts[0].usage.rows[0].counts = counts(0, 0, 0);
  const result = observeTeam({ ...input(records), comparison: plan });
  assert.equal(result.comparison.overall.reason, 'zero-baseline');
  assert.equal(result.comparison.overall.reduction, null);
  assert.equal(result.comparison.quality, 'unconfirmed');
  assert.equal(observeTeam({ ...input(records.slice(0, 2)), comparison: plan }).comparison.overall.reason,
    'insufficient-matched-coverage');
  records[3].measurement.attempts[0].speed = 'fast';
  assert.equal(observeTeam({ ...input(records), comparison: plan }).comparison.unmatched, 2);
});

test('mixed-model trials keep model breakdowns and never emit a pooled reduction', () => {
  const records = matched();
  for (const record of records) {
    addFailure(record);
    Object.assign(record.measurement.attempts[1], { verified: true, modelEvidence: key('worker-proof'),
      model: 'gpt-6.2-astra', speed: 'standard', effort: 'high' });
  }
  const result = observeTeam({ ...input(records), comparison: plan });
  assert.equal(result.comparison.overall, null);
  assert.equal(result.comparison.overallReason, 'no-common-aggregate-unit');
  assert.equal(result.comparison.byModel['gpt-6.2-astra'].reduction, 0);
  assert.equal(result.comparison.byModel['gpt-6.2-sol'].reduction, 0.3);
});

test('CLI output and rejection discard unapproved raw fields, IDs, and errors', () => {
  const record = makeRecord('opaque-credential-do-not-print');
  record.work.attempts[0].notes = 'PRIVATE-TRANSCRIPT';
  record.measurement.attempts[0].usage.originPath = 'C:\\Private\\Session';
  const result = spawnSync(process.execPath, [cli], { input: JSON.stringify(input([record])), encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).usage.total.total, 120);
  assert.doesNotMatch(result.stdout, /PRIVATE-TRANSCRIPT|Private|credential|team-lead/);
  const rejected = spawnSync(process.execPath, [cli], { input: '{"secret":"PRIVATE-TRANSCRIPT"', encoding: 'utf8' });
  assert.equal(rejected.status, 2);
  assert.equal(rejected.stdout, '');
  assert.doesNotMatch(rejected.stderr, /PRIVATE-TRANSCRIPT/);
  const conflict = structuredClone(record);
  conflict.measurement.attempts[0].usage.rows[0].counts.input++;
  assert.throws(() => observeTeam(input([record, conflict])), /conflicting work records/);
});


test('scope keys distinguish corrections from separate ranges, with repeatable source keys', () => {
  const record = makeRecord();
  const full = observeTeam(input([record]));
  const subset = observeTeam({ ...input([record]), scopeId: key('selected-projects') });
  assert.notEqual(full.key, subset.key);
  assert.deepEqual(full.works[0].trials[0].usage.observationKeys, subset.works[0].trials[0].usage.observationKeys);
  assert.equal(full.works[0].trials[0].usage.observationKeys.length, 1);
  assert.notEqual(full.works[0].trials[0].usage.observationKeys[0], record.measurement.attempts[0].usage.rows[0].id);
  record.measurement.attempts[0].usage.rows[0].counts.input++;
  assert.equal(observeTeam(input([record])).key, full.key);
});

test('unbound target, missing Astra, and different job classes cannot satisfy pair requirements', () => {
  const records = matched();
  records[0].measurement.acceptedTarget = key('other-target');
  const differentTarget = observeTeam({ ...input(records), comparison: plan });
  assert.equal(differentTarget.comparison.matched, 1);
  const unbound = differentTarget.works.find(work => work.acceptedLifetimeUsage.total === null);
  assert.ok(unbound.acceptedLifetimeUsage.reasons.includes('acceptance-target-unconfirmed'));
  const difficult = matched();
  for (const record of difficult) record.measurement.difficulty = 'unknown-cause';
  assert.equal(observeTeam({ ...input(difficult), comparison: plan }).comparison.matched, 0);
  const differentCategory = matched();
  for (const record of differentCategory.slice(2)) record.measurement.category = 'harness';
  const grouped = observeTeam({ ...input(differentCategory), comparison: plan }).comparison;
  assert.equal(grouped.quality, 'unconfirmed');
  assert.equal(grouped.overall, null);
  assert.deepEqual(grouped.cohorts.map(cohort => cohort.matched), [1, 1]);
  assert.ok(grouped.cohorts.every(cohort => cohort.overall.reduction === null));
});

test('adverse quality comparisons require equal follow-up; actual regressions block adoption', () => {
  const records = matched();
  records[1].measurement.quality.followupMs = 2000;
  records[1].measurement.quality.regressions = 1;
  const unmatchedWindow = observeTeam({ ...input(records), comparison: plan });
  assert.equal(unmatchedWindow.comparison.quality, 'unconfirmed');
  assert.equal(unmatchedWindow.candidate, null);
  for (const record of records) Object.assign(record.measurement.quality, {
    followupMs: 1000, regressions: 1, reopened: 1, severity: 'major',
  });
  const equalRegression = observeTeam({ ...input(records), comparison: plan });
  assert.equal(equalRegression.comparison.quality, 'regression-present');
  assert.equal(equalRegression.candidate, null);
});

test('post-acceptance trials do not change accepted lifetime; unmatched work retains human burden', () => {
  const accepted = makeRecord();
  reserve(accepted.work, { id: 'follow-up', role: 'explorer', agent: 'follow-up-owner' }, 160);
  settle(accepted.work, 'follow-up', 'completed', 170);
  accepted.measurement.attempts.push({ id: 'follow-up', targetId: supportTarget, usage: {
    source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
    rows: [{ id: key('follow-up-usage'), at: 165, counts: counts(15, 0, 5) }],
  } });
  const result = observeTeam(input([accepted]));
  assert.equal(result.usage.total.total, 140);
  assert.equal(result.works[0].acceptedLifetimeUsage.total.total, 120);
  const after = observeTeam(input([accepted], { start: 150, end: 190 }));
  assert.equal(after.works[0].elapsedInPeriodMs, 10);
  assert.equal(after.works[0].elapsedThroughAcceptanceMs, null);
  assert.equal(after.usage.total.total, 20);
  const failed = makeRecord('failed-work');
  failed.measurement.acceptedAt = null;
  failed.measurement.outcome = 'failed';
  failed.measurement.interventions = 8;
  failed.measurement.transcriptions = 6;
  addFailure(failed);
  delete failed.measurement.attempts[1].targetId;
  const burden = observeTeam(input([failed]));
  assert.equal(burden.works[0].evidence.interventions, 8);
  assert.equal(burden.works[0].evidence.transcriptions, 6);
  assert.equal(burden.groups.product.byOutcome.failed.periodUsage.observed.total, 120);
  assert.equal(burden.usage.observed.total, 120);
  assert.equal(burden.usage.unattributed.observed.total, 30);
  assert.equal(burden.usage.total, null);
});

test('only explicitly evidenced non-AI CI is excluded from conditions and model mix', () => {
  const records = matched();
  for (const record of records) record.measurement.external = [{
    id: 'ci', role: 'ci', state: 'completed', started: 140, ended: 144, targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
  }];
  const ordinaryCi = observeTeam({ ...input(records), comparison: plan });
  assert.equal(ordinaryCi.comparison.overall.reduction, 0.3);
  records[0].measurement.external[0].usage.completeThrough = 143;
  assert.equal(observeTeam({ ...input(records), comparison: plan }).comparison.matched, 1);
  records[0].measurement.external[0].usage.completeThrough = 144;
  assert.equal(observeTeam({ ...input(records), comparison: plan }).comparison.matched, 2);
  for (const record of records) {
    const ci = record.measurement.external[0];
    Object.assign(ci, { verified: true, model: 'gpt-6.2-sol', modelEvidence: key('proof'), effort: 'high',
      speed: record.measurement.arm === 'B' ? 'fast' : 'standard' });
    ci.usage.rows.push({ id: key(record.work.workId + '-ci-usage'), at: 141, counts: counts(8, 0, 2) });
  }
  assert.equal(observeTeam({ ...input(records), comparison: plan }).comparison.matched, 0);
});

test('invalid token values fail closed at the CLI as distinct from unknown optional counts', () => {
  const record = makeRecord();
  record.measurement.attempts[0].usage.rows[0].counts.cachedInput = -1;
  const rejected = spawnSync(process.execPath, [cli], { input: JSON.stringify(input([record])), encoding: 'utf8' });
  assert.equal(rejected.status, 2);
  assert.equal(rejected.stdout, '');
});


test('the documented CLI input distinguishes an open snapshot from a complete later period', () => {
  const record = makeRecord();
  record.work.attempts[0].state = 'running';
  delete record.work.attempts[0].ended;
  record.measurement.acceptedAt = null;
  const trial = record.measurement.attempts[0];
  delete trial.activeMs;
  delete trial.waitingMs;
  trial.usage.completeThrough = 145;
  assert.equal(observeTeam(input([record])).usage.total, null);
  assert.equal(observeTeam(input([record], { start: 100, end: 145 })).usage.total.total, 120);
});

test('Astra versions and isolation are checked independently of token arithmetic', () => {
  const compare = { ...plan, base: 'B', candidate: 'B63' };
  const records = matched();
  for (const record of records) {
    record.measurement.arm = record.measurement.arm === 'A' ? 'B' : 'B63';
    record.measurement.attempts[0].effort = 'high';
    addFailure(record);
    Object.assign(record.measurement.attempts[1], { verified: true, modelEvidence: key('astra-proof'),
      model: record.measurement.arm === 'B' ? 'gpt-6.2-astra' : 'gpt-6.3-astra', speed: 'standard', effort: 'high' });
  }
  const replaced = observeTeam({ ...input(records), comparison: compare }).comparison;
  assert.equal(replaced.matched, 2);
  assert.equal(replaced.overall, null);
  assert.equal(replaced.byModel['gpt-6.3-astra'].reduction, null);

  const isolated = matched();
  for (const record of isolated.filter(record => record.measurement.arm === 'B')) {
    record.measurement.arm = 'C';
    Object.assign(record.measurement.attempts[0], { model: 'gpt-6.3-astra', effort: 'medium' });
  }
  const evaluateC = () => observeTeam({ ...input(isolated), comparison: { ...plan, candidate: 'C' } }).comparison;
  assert.equal(evaluateC().matched, 0);
  for (const record of isolated) record.measurement.isolated = true;
  assert.equal(evaluateC().matched, 2);
  assert.equal(evaluateC().overall, null);
});


test('an older event watermark does not become complete when the ledger closes the trial', () => {
  const record = makeRecord();
  const trial = record.measurement.attempts[0];
  trial.usage.completeThrough = 135;
  const old = observeTeam(input([record]));
  assert.equal(old.usage.total, null);
  assert.ok(old.usage.reasons.includes('incomplete_coverage'));
  trial.usage.completeThrough = 140;
  assert.equal(observeTeam(input([record])).usage.total.total, 120);
});

test('acceptance with no matching completed target remains separately unconfirmed', () => {
  const record = makeRecord();
  record.measurement.acceptedTarget = key('future-target');
  const report = observeTeam(input([record]));
  assert.equal(report.works[0].accepted, false);
  assert.equal(report.works[0].outcome, 'acceptance-unconfirmed');
  assert.equal(report.groups.product.accepted, 0);
  assert.equal(report.groups.product.unconfirmedAcceptances, 1);
  assert.equal(report.groups.product.byOutcome['acceptance-unconfirmed'].works, 1);
  assert.equal(report.works[0].acceptedLifetimeUsage.total, null);
});

test('matching both arms on an incorrect reviewer model cannot satisfy the comparison', () => {
  const records = matched();
  for (const record of records) {
    reserve(record.work, { id: 'qa', role: 'harness-qa', agent: 'qa-owner', targetId: supportTarget }, 120);
    settle(record.work, 'qa', 'completed', 143);
    record.measurement.attempts.push({
      id: 'qa', verified: true, model: 'gpt-6.1-terra', effort: 'high', speed: 'standard',
      modelEvidence: key('qa-turn'), usage: { source: 'codex-turn', scope: 'exclusive', mode: 'events',
        complete: true, rows: [{ id: key(record.work.workId + 'qa-usage'), at: 140, counts: counts(1, 0, 0) }] },
    });
  }
  assert.equal(observeTeam({ ...input(records), comparison: plan }).comparison.matched, 0);
  for (const record of records) record.measurement.attempts[1].model = 'gpt-6.2-sol';
  assert.equal(observeTeam({ ...input(records), comparison: plan }).comparison.matched, 2);
});

test('an unaccepted comparison work retains coverage and gate failure before any rate is adopted', () => {
  const records = matched();
  const failed = makeRecord('failed-candidate', 80, 20, 'B');
  failed.measurement.acceptedAt = null;
  failed.measurement.outcome = 'failed';
  failed.measurement.quality.requiredChecks = 'failed';
  const report = observeTeam({ ...input([...records, failed]), comparison: plan });
  assert.equal(report.comparison.matched, 2);
  assert.equal(report.comparison.unmatched, 1);
  assert.equal(report.comparison.overall.reduction, null);
  assert.equal(report.comparison.quality, 'gate-failed');
  assert.equal(report.groups.product.byOutcome.failed.periodUsage.total.total, 100);
  assert.equal(report.candidate, null);
});


test('the CLI retains the sole exclusive child and its provenance when the parent includes it', () => {
  const record = makeRecord();
  addFailure(record);
  const [parent, child] = record.measurement.attempts;
  parent.usage.scope = 'inclusive';
  child.usage.rows = structuredClone(parent.usage.rows);
  const result = spawnSync(process.execPath, [cli], { input: JSON.stringify(input([record])), encoding: 'utf8' });
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observed.total, 120);
  const trials = report.works[0].trials;
  assert.equal(trials[0].usage.observationKeys.length, 0);
  assert.equal(trials[1].usage.observationKeys.length, 1);
});


test('a later acceptance cannot remove a historically unaccepted comparison work', () => {
  const records = matched();
  const later = makeRecord('later-candidate', 65, 15, 'B');
  later.measurement.acceptedAt = null;
  later.measurement.outcome = 'unaccepted';
  const evaluate = () => observeTeam({ ...input([...records, later]), comparison: plan });
  const pending = evaluate();
  assert.equal(pending.comparison.unmatched, 1);
  assert.equal(pending.comparison.overall.reduction, null);
  later.measurement.acceptedAt = 225;
  const subsequent = evaluate();
  assert.deepEqual(subsequent.comparison, pending.comparison);
  assert.equal(subsequent.groups.product.byOutcome.unaccepted.works, 1);
  assert.equal(subsequent.groups.product.accepted, 4);
  assert.equal(subsequent.usage.total.total, 420);
});

test('an unclassifiable candidate still reports its explicit gate failure', () => {
  const records = matched();
  const failed = makeRecord('unclassified-candidate', 80, 20, 'B');
  failed.measurement.acceptedAt = null;
  delete failed.measurement.difficulty;
  failed.measurement.quality.requiredChecks = 'failed';
  const report = observeTeam({ ...input([...records, failed]), comparison: plan });
  assert.equal(report.comparison.unmatched, 1);
  assert.equal(report.comparison.quality, 'gate-failed');
  assert.equal(report.candidate, null);
});

test('an ongoing trial only contributes time observed in the measurement window', () => {
  const record = makeRecord();
  const [attempt] = record.work.attempts;
  attempt.state = 'running';
  delete attempt.ended;
  record.measurement.acceptedAt = null;
  const [meta] = record.measurement.attempts;
  delete meta.activeMs;
  delete meta.waitingMs;
  const absent = observeTeam(input([record]));
  assert.equal(absent.stages.parent.elapsedInPeriodMs, null);
  assert.equal(absent.works[0].elapsedInPeriodMs, null);
  meta.observedThrough = 145;
  const observed = observeTeam(input([record]));
  assert.equal(observed.stages.parent.elapsedInPeriodMs, null);
  assert.equal(observed.stages.parent.elapsedObservedMs, 40);
  assert.equal(observed.stages.parent.durationUnconfirmed, 1);
  assert.equal(observed.works[0].elapsedInPeriodMs, 45);
  const boundary = observeTeam(input([record], { start: 145, end: 155 }));
  assert.equal(boundary.stages.parent.elapsedInPeriodMs, null);
  assert.equal(boundary.stages.parent.startedOrCarried, 0);
  assert.equal(boundary.stages.parent.durationUnconfirmed, 1);
  assert.equal(boundary.works[0].elapsedInPeriodMs, null);
  const later = observeTeam(input([record], { start: 200, end: 300 }));
  assert.equal(later.stages.parent.elapsedInPeriodMs, null);
  assert.equal(later.works[0].elapsedInPeriodMs, null);
});

test('comparison checks conditions of a trial that started before acceptance and ended later', () => {
  const records = matched();
  const candidate = records[1];
  reserve(candidate.work, { id: 'straddled', role: 'worker', agent: 'worker' }, 140);
  settle(candidate.work, 'straddled', 'completed', 170);
  candidate.measurement.attempts.push({ id: 'straddled', targetId: supportTarget });
  const compared = observeTeam({ ...input(records), comparison: plan });
  assert.equal(compared.comparison.matched, 1);
  assert.equal(compared.comparison.quality, 'unconfirmed');
});

test('a damaged copy of an identifiable original also quarantines its valid owner', () => {
  const original = makeRecord();
  const delayed = makeRecord('delayed');
  delayed.work.start = 200;
  Object.assign(delayed.work.attempts[0], { started: 205, ended: 240 });
  delayed.measurement.acceptedAt = 245;
  const row = delayed.measurement.attempts[0].usage.rows[0];
  row.id = original.measurement.attempts[0].usage.rows[0].id;
  row.at = 230;
  row.counts.cachedInput = 101;
  const report = observeTeam(input([original, delayed]));
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observed, null);
  assert.ok(report.usage.reasons.includes('conflicting_id'));
});

test('malformed acceptance times are rejected instead of silently excluding observed work', () => {
  const record = makeRecord();
  record.measurement.acceptedAt = '145';
  const result = spawnSync(process.execPath, [cli], { input: JSON.stringify(input([record])), encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
});


test('an unverified prior acceptance cannot hide a pending comparison work', () => {
  const records = matched();
  const work = makeRecord('backdated-candidate', 60, 10, 'B');
  work.work.start = 70;
  const [first] = work.work.attempts;
  first.started = 75;
  first.ended = 85;
  work.measurement.attempts[0].activeMs = 7;
  work.measurement.attempts[0].waitingMs = 3;
  work.measurement.attempts[0].usage.rows[0].at = 80;
  reserve(work.work, { id: 'continued', role: 'explorer', agent: 'phase-two' }, 125);
  settle(work.work, 'continued', 'completed', 135);
  work.measurement.attempts.push({
    id: 'continued', targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
      rows: [{ id: key('continued-usage'), at: 130, counts: counts(20, 0, 10) }] },
  });
  work.measurement.acceptedAt = 90;
  work.measurement.acceptedTarget = key('unbound');
  const evaluate = () => observeTeam({ ...input([...records, work]), comparison: plan });
  const unconfirmed = evaluate();
  assert.equal(unconfirmed.comparison.unmatched, 1);
  assert.equal(unconfirmed.comparison.overall.reduction, null);
  assert.equal(unconfirmed.groups.product.byOutcome['acceptance-unconfirmed'].periodUsage.total.total, 30);
  work.measurement.acceptedTarget = supportTarget;
  const confirmed = evaluate();
  assert.equal(confirmed.comparison.unmatched, 0);
  assert.equal(confirmed.comparison.overall.reduction, 0.3);
  assert.equal(confirmed.usage.total.total, unconfirmed.usage.total.total);
});

test('later acceptance preserves the recorded work outcome for the earlier interval', () => {
  const failed = makeRecord('failed-work');
  failed.measurement.acceptedAt = null;
  failed.measurement.outcome = 'failed';
  const before = observeTeam(input([failed]));
  failed.measurement.acceptedAt = 225;
  const after = observeTeam(input([failed]));
  assert.deepEqual(after.groups.product.byOutcome, before.groups.product.byOutcome);
  assert.equal(after.groups.product.byOutcome.failed.periodUsage.total.total, 120);
});

test('an explicit failed gate remains visible even with target confirmation and no matched pair', () => {
  const record = makeRecord('no-baseline', 80, 20, 'B');
  record.measurement.quality.requiredChecks = 'failed';
  const result = observeTeam({ ...input([record]), comparison: plan }).comparison;
  assert.equal(result.matched, 0);
  assert.equal(result.quality, 'gate-failed');
});

test('gates fail before cohort deterioration, even with complete matched pairs', () => {
  const records = matched();
  records[1].measurement.interventions = 8;
  for (const record of records) record.measurement.quality.requiredChecks = 'failed';
  let result = observeTeam({ ...input(records), comparison: plan });
  assert.equal(result.comparison.quality, 'gate-failed');
  assert.equal(result.comparison.cohorts[0].quality, 'gate-failed');
  assert.equal(result.candidate, null);
  for (const record of records.filter(record => record.measurement.arm === 'B')) {
    record.measurement.quality.requiredChecks = 'passed';
  }
  result = observeTeam({ ...input(records), comparison: plan });
  assert.equal(result.comparison.quality, 'gate-failed');
  assert.equal(result.candidate, null);
});

test('prior inactivity does not remove a failed nominated work from a comparison', () => {
  const records = matched();
  const failed = makeRecord('prior-failure', 80, 20, 'B');
  failed.work.start = 50;
  Object.assign(failed.work.attempts[0], { started: 55, ended: 90 });
  failed.measurement.attempts[0].usage.rows[0].at = 70;
  failed.measurement.acceptedAt = null;
  failed.measurement.outcome = 'failed';
  failed.measurement.quality.requiredChecks = 'failed';
  const result = observeTeam({ ...input([...records, failed]), comparison: plan });
  assert.equal(result.works.length, 4);
  assert.equal(result.comparison.unmatched, 1);
  assert.equal(result.comparison.quality, 'gate-failed');
  assert.equal(result.comparison.overall.reduction, null);
});

test('uses verified events before the acceptance cutoff even when an attempt spans it', () => {
  const record = makeRecord();
  reserve(record.work, { id: 'crossing-acceptance', role: 'worker', agent: 'worker' }, 140);
  settle(record.work, 'crossing-acceptance', 'completed', 170);
  record.measurement.attempts.push({ id: 'crossing-acceptance', targetId: supportTarget, usage: {
    source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
    rows: [
      { id: key('before-acceptance'), at: 142, counts: counts(8, 0, 2) },
      { id: key('at-acceptance'), at: 145, counts: counts(9, 0, 1) },
      { id: key('after-acceptance'), at: 160, counts: counts(18, 0, 2) },
    ],
  } });
  const report = observeTeam(input([record]));
  assert.equal(report.usage.total.total, 160);
  assert.equal(report.works[0].acceptedLifetimeUsage.total.total, 130);
});

test('dated historical outcomes survive after a current snapshot drops its provisional label', () => {
  const record = makeRecord();
  record.measurement.acceptedAt = null;
  record.measurement.outcome = 'failed';
  record.measurement.outcomeHistory = [{ at: 144, outcome: 'failed' }];
  const before = observeTeam(input([record]));
  record.measurement.acceptedAt = 225;
  delete record.measurement.outcome;
  const corrected = observeTeam(input([record]));
  assert.deepEqual(corrected.groups.product.byOutcome, before.groups.product.byOutcome);
  const prior = observeTeam(input([record], { start: 100, end: 143 }));
  assert.equal(prior.works[0].outcome, 'unknown');
});

test('running trials can supply measured active and wait time through a verified horizon', () => {
  const record = makeRecord();
  const [attempt] = record.work.attempts;
  attempt.state = 'running';
  delete attempt.ended;
  record.measurement.acceptedAt = null;
  const [meta] = record.measurement.attempts;
  meta.observedThrough = 145;
  const report = observeTeam(input([record], { start: 100, end: 145 }));
  assert.equal(report.stages.parent.activeMs, 20);
  assert.equal(report.stages.parent.waitingMs, 15);
  const clipped = observeTeam(input([record], { start: 120, end: 140 }));
  assert.equal(clipped.stages.parent.activeMs, null);
  assert.equal(clipped.stages.parent.waitingMs, null);
});

test('an instantaneous acceptance support trial is checked even though its events are outside the lifetime cutoff', () => {
  const records = matched();
  for (const record of records) {
    record.measurement.attempts[0].targetId = key('earlier-version');
    reserve(record.work, { id: 'support', role: 'harness-qa', agent: 'qa-owner', targetId: supportTarget }, 145);
    settle(record.work, 'support', 'completed', 145);
    record.measurement.attempts.push({ id: 'support', verified: true, model: 'gpt-6.1-terra',
      modelEvidence: key('instant-proof'), effort: 'high', speed: 'standard', usage: {
        source: 'codex-turn', scope: 'exclusive', mode: 'events', complete: true,
        rows: [{ id: key(record.work.workId + '-instant'), at: 145, counts: counts(8, 0, 2) }],
      } });
  }
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  assert.equal(evaluate().comparison.matched, 0);
  for (const record of records) record.measurement.attempts[1].model = 'gpt-6.2-sol';
  const correct = evaluate();
  assert.equal(correct.comparison.matched, 2);
  assert.equal(correct.comparison.overall.reduction, 0.3);
});

test('closing a ledger run preserves the measured active and wait interval', () => {
  const record = makeRecord();
  const [attempt] = record.work.attempts;
  attempt.state = 'running';
  delete attempt.ended;
  record.measurement.acceptedAt = null;
  record.measurement.attempts[0].observedThrough = 145;
  const evaluate = () => observeTeam(input([record], { start: 100, end: 150 }));
  const open = evaluate();
  attempt.state = 'completed';
  attempt.ended = 170;
  const closed = evaluate();
  assert.equal(open.stages.parent.activeObservedMs, 20);
  assert.equal(closed.stages.parent.activeObservedMs, 20);
  assert.equal(closed.stages.parent.activeMs, null);
  assert.equal(closed.stages.parent.activeMissing, 1);
  assert.equal(closed.stages.parent.waitingObservedMs, 15);
  assert.equal(closed.stages.parent.waitingMs, null);
  assert.equal(closed.stages.parent.waitingMissing, 1);
  assert.equal(closed.stages.parent.elapsedInPeriodMs, 45);
  assert.equal(closed.works[0].trials[0].observedThrough, 145);
  assert.equal(closed.works[0].trials[0].phaseCoverageComplete, false);
});

test('an incomplete work inventory cannot confirm a comparison or emit a candidate', () => {
  const records = matched();
  records[1].measurement.inventoryComplete = false;
  records[1].measurement.interventions = 8;
  const report = observeTeam({ ...input(records), comparison: plan });
  assert.equal(report.comparison.matched, 1);
  assert.equal(report.comparison.unmatched, 2);
  assert.equal(report.comparison.quality, 'unconfirmed');
  assert.equal(report.candidate, null);
});

test('an invalid comparison arm is rejected and partial execution conditions retain the verified model', () => {
  const record = makeRecord();
  delete record.measurement.attempts[0].speed;
  const result = observeTeam(input([record]));
  assert.equal(result.usage.total.total, 120);
  assert.equal(result.usage.byModel['gpt-6.2-sol'].total.total, 120);
  assert.equal(result.usage.byModel.unknown, undefined);
  assert.equal(result.works[0].trials[0].speed, null);
  record.measurement.arm = 'b';
  const invalid = spawnSync(process.execPath, [cli], { input: JSON.stringify(input([record])), encoding: 'utf8' });
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
});

test('a partial comparison registration remains in coverage without an assigned arm', () => {
  const records = matched();
  const other = makeRecord('unassigned-failure');
  other.measurement.acceptedAt = null;
  other.measurement.outcome = 'failed';
  other.measurement.match = key('known-comparison-link');
  other.measurement.quality.requiredChecks = 'failed';
  delete other.measurement.arm;
  const evaluate = () => observeTeam({ ...input([...records, other]), comparison: plan });
  const incomplete = evaluate();
  assert.equal(incomplete.comparison.unassigned, 1);
  assert.equal(incomplete.comparison.unmatched, 1);
  assert.equal(incomplete.comparison.overall.reduction, null);
  assert.equal(incomplete.comparison.quality, 'gate-failed');
  assert.equal(incomplete.candidate, null);
  delete other.measurement.match;
  const unrelated = evaluate();
  assert.equal(unrelated.comparison.unmatched, 0);
  assert.equal(unrelated.comparison.overall.reduction, 0.3);
  assert.equal(unrelated.usage.total.total, incomplete.usage.total.total);
  other.measurement.match = 'typo';
  assert.throws(evaluate, /invalid comparison reference/);
});

test('a comparison reference cannot establish different pairs even with different accepted targets', () => {
  const records = matched();
  for (const record of records.slice(2)) {
    record.measurement.acceptedTarget = key('another-fixed-target');
    record.measurement.attempts[0].targetId = record.measurement.acceptedTarget;
    record.measurement.match = records[0].measurement.match;
  }
  const evaluate = () => observeTeam({ ...input(records), comparison: plan }).comparison;
  const reused = evaluate();
  assert.equal(reused.matched, 0);
  assert.equal(reused.unmatched, 4);
  records[2].measurement.category = records[3].measurement.category = 'harness';
  assert.equal(evaluate().matched, 0);
  records[2].measurement.category = records[3].measurement.category = 'product';
  records[2].measurement.match = records[3].measurement.match = key('unique-second-match');
  assert.equal(evaluate().matched, 2);
  assert.equal(evaluate().overall.reduction, 0.3);
});

test('model comparisons use the roles whose tokens precede the acceptance cutoff', () => {
  const records = matched();
  for (const record of records) {
    if (record.measurement.arm === 'B') {
      record.measurement.arm = 'C';
      record.measurement.isolated = true;
      Object.assign(record.measurement.attempts[0], { model: 'gpt-6.3-astra', effort: 'medium' });
    }
    for (const [id, started, ended, model] of [
      ['metered', 115, 140, 'gpt-6.2-sol'],
      ['evidence', 145, 145, 'gpt-6.1-terra'],
    ]) {
      reserve(record.work, { id, role: 'worker', task: id, agent: 'worker' }, started);
      settle(record.work, id, 'completed', ended);
      record.measurement.attempts.push({
        id, targetId: supportTarget, verified: true, model, modelEvidence: key('work-proof'),
        effort: 'high', speed: 'standard', usage: { source: 'approved-record', scope: 'exclusive', mode: 'events',
          complete: true, rows: [{ id: key(record.work.workId + '-' + id), at: started, counts: counts(8, 0, 2) }] },
      });
    }
  }
  const result = observeTeam({ ...input(records), comparison: { ...plan, candidate: 'C' } }).comparison;
  assert.equal(result.matched, 2);
  assert.equal(result.byModel['gpt-6.2-sol'].reduction, null);
  assert.equal(result.byModel['gpt-6.2-sol'].reason, 'different-model-role-mix');
});

test('a reused reference is detected before selecting a comparison arm or the time window', () => {
  const records = matched();
  const outsideArm = makeRecord('isolated-c', 80, 20, 'C');
  outsideArm.measurement.category = 'harness';
  outsideArm.measurement.isolated = true;
  outsideArm.measurement.acceptedTarget = key('isolated-target');
  Object.assign(outsideArm.measurement.attempts[0], { model: 'gpt-6.3-astra', effort: 'medium',
    targetId: outsideArm.measurement.acceptedTarget });
  outsideArm.measurement.match = records[0].measurement.match;
  const evaluate = () => observeTeam({ ...input([...records, outsideArm]), comparison: plan }).comparison;
  assert.equal(evaluate().matched, 1);
  assert.equal(evaluate().reusedMatchCount, 1);
  assert.equal(evaluate().overall.reduction, null);
  outsideArm.work.start = 50;
  Object.assign(outsideArm.work.attempts[0], { started: 55, ended: 90 });
  outsideArm.measurement.attempts[0].usage.rows[0].at = 70;
  outsideArm.measurement.acceptedAt = 95;
  assert.equal(evaluate().matched, 1);
  outsideArm.measurement.match = key('corrected-independent-match');
  assert.equal(evaluate().matched, 2);
  assert.equal(evaluate().overall.reduction, 0.3);
});

test('an unrelated later reset does not discard a verified exclusive cumulative interval', () => {
  const record = makeRecord();
  record.work.attempts[0].ended = 195;
  record.measurement.acceptedAt = null;
  const [parent] = record.measurement.attempts;
  const shared = { id: key('shared-counter'), from: 120, to: 160, sameGeneration: true,
    before: counts(0, 0, 0), after: counts(8, 0, 0) };
  parent.usage = { source: 'codex-counter', scope: 'inclusive', mode: 'cumulative', complete: false,
    rows: [shared,
      { id: key('bridge'), from: 160, to: 170, sameGeneration: true, before: counts(8, 0, 0), after: counts(9, 0, 0) },
      { id: key('later-reset'), from: 170, to: 190, sameGeneration: false, before: counts(9, 0, 0), after: counts(1, 0, 0) },
    ] };
  reserve(record.work, { id: 'child-counter', task: 'child', role: 'worker', agent: 'worker' }, 120);
  settle(record.work, 'child-counter', 'completed', 160);
  record.measurement.attempts.push({ id: 'child-counter', parent: 'parent', targetId: supportTarget,
    usage: { source: 'codex-counter', scope: 'exclusive', mode: 'cumulative', complete: true, rows: [shared] } });
  const evaluated = observeTeam(input([record], { start: 120, end: 160 }));
  assert.equal(evaluated.usage.observed.total, 8);
  assert.equal(evaluated.usage.total, null);
  const child = evaluated.works[0].trials.find(trial => trial.role === 'worker');
  assert.equal(child.usage.total.total, 8);
  assert.equal(child.usage.observationKeys.length, 1);
});

test('a bad far endpoint does not hide a conflict at the shared endpoint in the CLI', () => {
  const record = makeRecord();
  record.work.attempts[0].ended = 195;
  record.measurement.acceptedAt = null;
  const shared = { id: key('shared-boundary'), from: 120, to: 160, sameGeneration: true,
    before: counts(0, 0, 0), after: counts(8, 0, 0) };
  const next = { id: key('following-boundary'), from: 160, to: 190, sameGeneration: true,
    before: counts(4, 0, 0), after: counts(12, 15, 0) };
  record.measurement.attempts[0].usage = { source: 'codex-counter', scope: 'inclusive', mode: 'cumulative',
    complete: false, rows: [shared, next] };
  reserve(record.work, { id: 'child', role: 'worker', agent: 'worker' }, 120);
  settle(record.work, 'child', 'completed', 160);
  record.measurement.attempts.push({ id: 'child', targetId: supportTarget, usage: {
    source: 'codex-counter', scope: 'exclusive', mode: 'cumulative', complete: true, rows: [shared] } });
  const calculate = () => observeTeam(input([record], { start: 120, end: 160 }));
  assert.ok(calculate().usage.reasons.includes('conflicting_id'));
  assert.equal(calculate().usage.observed, null);
  next.before.input = 8;
  assert.equal(calculate().usage.observed.total, 8);
});

test('a failed baseline gate suppresses a candidate arising from another matched pair', () => {
  const records = matched();
  records[0].measurement.quality.requiredChecks = 'failed';
  records[3].measurement.interventions = 2;
  const result = observeTeam({ ...input(records), comparison: plan });
  assert.equal(result.comparison.quality, 'gate-failed');
  assert.equal(result.candidate, null);
});

test('the same adverse evidence produces one candidate key across observation scopes', () => {
  const records = matched();
  records[1].measurement.interventions = 1;
  const team = observeTeam({ ...input(records), comparison: plan });
  const project = observeTeam({ ...input(records), scopeId: key('one-project'), comparison: plan });
  assert.notEqual(team.key, project.key);
  assert.equal(team.candidate.key, project.candidate.key);
});

test('conflicting origins do not hide other verified events or their observation keys', () => {
  const original = makeRecord();
  const rerun = makeRecord('rerun-source');
  const made = original.measurement.attempts[0].usage.rows;
  made.push({ id: key('shared-but-ambiguous'), at: 132, counts: counts(8, 0, 2) });
  rerun.measurement.attempts[0].usage.rows = [structuredClone(made[1])];
  const report = observeTeam(input([original, rerun]));
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observed.total, 120);
  assert.equal(report.works.flatMap(work => work.trials.flatMap(trial => trial.usage.observationKeys)).length, 1);
});

test('an invalid coverage timestamp on a repeated origin leaves other observed rows intact', () => {
  const original = makeRecord();
  const duplicate = makeRecord('duplicate-at-horizon');
  const [first] = original.measurement.attempts;
  const shared = { id: key('ambiguous-at-horizon'), at: 132, counts: counts(8, 0, 2) };
  first.usage.rows.push(shared);
  first.usage.completeThrough = 132;
  duplicate.measurement.attempts[0].usage.rows = [structuredClone(shared)];
  const result = observeTeam(input([original, duplicate]));
  assert.equal(result.usage.total, null);
  assert.equal(result.usage.observed.total, 120);
  assert.ok(result.usage.reasons.includes('outside_coverage'));
  assert.equal(result.works.flatMap(work => work.trials.flatMap(trial => trial.usage.observationKeys)).length, 1);
});

test('a compensating evidence-only speed cannot hide differing speeds of metered work', () => {
  const records = matched();
  for (const record of records) {
    const baseline = record.measurement.arm === 'A';
    const [parent] = record.measurement.attempts;
    parent.speed = baseline ? 'standard' : 'fast';
    reserve(record.work, { id: 'instant-evidence', role: 'parent', task: 'acceptance', agent: 'parent' }, 145);
    settle(record.work, 'instant-evidence', 'completed', 145);
    record.measurement.attempts.push({
      id: 'instant-evidence', targetId: supportTarget, verified: true, model: 'gpt-6.2-sol',
      modelEvidence: key('instant-proof'), effort: parent.effort, speed: baseline ? 'fast' : 'standard',
      usage: { source: 'codex-turn', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
    });
  }
  const result = observeTeam({ ...input(records), comparison: plan }).comparison;
  assert.equal(result.matched, 0);
  assert.equal(result.quality, 'unconfirmed');
  assert.equal(result.overall.base.median, 100);
  assert.equal(result.overall.candidate.median, 70);
  assert.equal(result.overall.reduction, null);
  assert.equal(result.overallReason, 'different-metered-settings');
});

test('known classification errors fail closed while omitted fields stay unknown', () => {
  const record = makeRecord();
  delete record.measurement.difficulty;
  assert.equal(observeTeam(input([record])).works[0].difficulty, null);
  record.measurement.difficulty = 'specifed';
  const result = spawnSync(process.execPath, [cli], { input: JSON.stringify(input([record])), encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
});

test('cumulative overlap leaves disjoint verified usage and its observation key', () => {
  const record = makeRecord();
  record.measurement.attempts[0].usage = {
    source: 'codex-counter', scope: 'exclusive', mode: 'cumulative', complete: false,
    rows: [
      { id: key('disjoint'), from: 105, to: 115, sameGeneration: true, before: counts(0, 0, 0), after: counts(8, 0, 0) },
      { id: key('left-overlap'), from: 120, to: 135, sameGeneration: true, before: counts(8, 0, 0), after: counts(12, 0, 0) },
      { id: key('right-overlap'), from: 130, to: 140, sameGeneration: true, before: counts(10, 0, 0), after: counts(15, 0, 0) },
    ],
  };
  const result = observeTeam(input([record]));
  assert.equal(result.usage.total, null);
  assert.equal(result.usage.observed.total, 8);
  assert.ok(result.usage.reasons.includes('overlap'));
  assert.equal(result.works[0].trials[0].usage.observationKeys.length, 1);
});

test('whole-run evidence can classify non-AI CI even across the acceptance cutoff', () => {
  const records = matched();
  for (const record of records) record.measurement.external = [{
    id: 'non-ai-followup', role: 'ci', state: 'completed', started: 140, ended: 160, targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
      completeThrough: 160, rows: [] },
  }];
  const evaluate = () => observeTeam({ ...input(records), comparison: plan }).comparison;
  assert.equal(evaluate().matched, 2);
  assert.equal(evaluate().overall.reduction, 0.3);
  records[0].measurement.external[0].usage.completeThrough = 145;
  assert.equal(evaluate().matched, 1);
});

test('a complete empty period has verified zero usage, unlike an unobserved period', () => {
  const record = makeRecord();
  const period = { start: 140, end: 150 };
  const complete = observeTeam(input([record], period));
  assert.equal(complete.works[0].accepted, true);
  assert.equal(complete.usage.total.total, 0);
  assert.equal(complete.usage.observed.input, 0);
  const incomplete = observeTeam({ ...input([record], period), inventoryComplete: false });
  assert.equal(incomplete.usage.total, null);
  assert.ok(incomplete.usage.reasons.includes('inventory-unconfirmed'));
  assert.equal(observeTeam(input([], period)).usage.total.total, 0);
});

test('a complete trial inventory establishes zero time for roles without trials', () => {
  const record = makeRecord();
  const observed = stage => [stage.elapsedInPeriodMs, stage.activeMs, stage.waitingMs];
  const complete = observeTeam(input([record]));
  assert.deepEqual(observed(complete.stages.parent), [35, 20, 15]);
  assert.deepEqual(observed(complete.stages.worker), [0, 0, 0]);
  assert.deepEqual(observed(complete.works[0].stages.worker), [0, 0, 0]);
  record.measurement.inventoryComplete = false;
  const incomplete = observeTeam({ ...input([record]), inventoryComplete: false });
  assert.deepEqual(observed(incomplete.stages.worker), [null, null, null]);
  assert.deepEqual(observed(incomplete.works[0].stages.worker), [null, null, null]);
});

test('work elapsed time includes a completion exactly at the period start', () => {
  const record = makeRecord();
  const atCompletion = observeTeam(input([record], { start: 140, end: 150 }));
  const work = atCompletion.works[0];
  assert.equal(work.elapsedInPeriodMs, 5);
  assert.equal(work.trials.length, 0);
  assert.equal(atCompletion.usage.total.total, 0);
  assert.equal(work.acceptedLifetimeUsage.total.total, 120);
  const afterCompletion = observeTeam(input([record], { start: 141, end: 150 }));
  assert.equal(afterCompletion.works[0].elapsedInPeriodMs, 0);
});

test('an unconfirmed acceptance claim cannot extend the observed elapsed time', () => {
  const record = makeRecord();
  record.measurement.acceptedAt = 195;
  record.measurement.acceptedTarget = key('unsupported-target');
  const report = observeTeam(input([record]));
  assert.equal(report.works[0].elapsedInPeriodMs, 40);
  assert.equal(report.works[0].outcome, 'acceptance-unconfirmed');
});

test('cross-generation counters never produce an inferred subcount delta violation', () => {
  const record = makeRecord();
  record.measurement.attempts[0].usage = {
    source: 'codex-counter', scope: 'exclusive', mode: 'cumulative', complete: false,
    rows: [{ id: key('restarted-counter'), from: 110, to: 130, sameGeneration: false,
      before: counts(9, 0, 0), after: counts(10, 2, 0) }],
  };
  const evaluate = () => observeTeam(input([record])).usage;
  assert.ok(evaluate().reasons.includes('reset'));
  assert.ok(!evaluate().reasons.includes('invalid_delta'));
  assert.equal(evaluate().total, null);
  record.measurement.attempts[0].usage.rows[0].sameGeneration = true;
  assert.ok(!evaluate().reasons.includes('reset'));
  assert.ok(evaluate().reasons.includes('invalid_delta'));
  record.measurement.attempts[0].usage.rows[0].sameGeneration = false;
  record.measurement.attempts[0].usage.rows[0].after = counts(1, 0, 0);
  assert.ok(evaluate().reasons.includes('reset'));
  assert.ok(!evaluate().reasons.includes('invalid_delta'));
});


test('known unresolved major regressions stay with the original work', () => {
  const records = matched();
  const quality = records[1].measurement.quality;
  Object.assign(quality, { severity: 'major', regressions: 1 });
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  for (const flag of [undefined, true]) {
    quality.unresolvedMajor = flag;
    const result = evaluate();
    assert.equal(result.comparison.quality, 'regression-present');
    assert.equal(result.comparison.unresolvedMajor, true);
    assert.equal(result.candidate, null);
  }
  quality.unresolvedMajor = false;
  assert.equal(evaluate().comparison.quality, 'worsened');
  assert.ok(evaluate().candidate);
  const unassigned = makeRecord('outstanding-major');
  unassigned.measurement.arm = null;
  unassigned.measurement.quality.unresolvedMajor = true;
  const unrelatedPair = observeTeam({ ...input([...records, unassigned]), comparison: plan });
  assert.equal(unrelatedPair.comparison.unresolvedMajor, true);
  assert.equal(unrelatedPair.candidate, null);
});

test('window inventory can establish zero while acceptance history is incomplete', () => {
  const record = makeRecord();
  record.measurement.inventoryComplete = false;
  const period = { start: 140, end: 150 };
  const evaluate = complete => observeTeam({ ...input([record], period), inventoryComplete: complete });
  const complete = evaluate(true);
  assert.equal(complete.usage.total.total, 0);
  assert.equal(complete.works[0].usage.total.total, 0);
  assert.equal(complete.groups.product.byDifficulty.bounded.periodUsage.total.total, 0);
  assert.equal(complete.groups.product.byOutcome.accepted.periodUsage.total.total, 0);
  assert.equal(complete.works[0].acceptedLifetimeUsage.total, null);
  const incomplete = evaluate(false);
  assert.equal(incomplete.usage.total, null);
  assert.equal(incomplete.works[0].usage.total, null);
  assert.equal(incomplete.groups.product.byOutcome.accepted.periodUsage.total, null);
});

test('matched model observations retain measured statistics while other usage is missing', () => {
  const records = matched();
  for (const record of records) {
    addFailure(record);
    Object.assign(record.measurement.attempts[1], { verified: true, modelEvidence: key('worker-proof'),
      model: 'gpt-6.2-astra', speed: 'standard', effort: 'high' });
  }
  records[1].measurement.attempts[0].usage.complete = false;
  const result = observeTeam({ ...input(records), comparison: plan });
  const astra = result.comparison.byModel['gpt-6.2-astra'];
  assert.deepEqual(astra.base, { measured: 2, missing: 0, min: 30, median: 30, max: 30 });
  assert.deepEqual(astra.candidate, astra.base);
  assert.equal(astra.reason, 'missing-comparable-usage');
  assert.equal(astra.reduction, null);
  assert.equal(result.comparison.byModel['gpt-6.2-sol'].candidate.measured, 1);
});

test('zero in a clipped window does not imply the whole CI trial was non-AI', () => {
  const record = makeRecord();
  record.measurement.external = [{
    id: 'ci', role: 'ci', state: 'completed', started: 140, ended: 160, targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
      completeThrough: 150, rows: [] },
  }];
  const period = { start: 140, end: 150 };
  const evaluate = () => observeTeam(input([record], period));
  const partial = evaluate();
  assert.equal(partial.usage.total.total, 0);
  assert.equal(partial.usage.byModel.unknown.total.total, 0);
  assert.equal(partial.usage.byModel['non-ai-ci'], undefined);
  record.measurement.external[0].usage.completeThrough = 160;
  const full = evaluate();
  assert.equal(full.usage.total.total, 0);
  assert.equal(full.usage.byModel['non-ai-ci'].total.total, 0);
  assert.equal(full.usage.byModel.unknown, undefined);
});


test('CI with unverified or unrecognized model evidence stays outside the non-AI group', () => {
  const records = matched();
  const ci = {
    id: 'ci', role: 'ci', state: 'completed', started: 140, ended: 160, targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
  };
  records[1].measurement.external = [ci];
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  assert.equal(evaluate().comparison.matched, 2);
  assert.equal(evaluate().usage.byModel['non-ai-ci'].total.total, 0);
  const checkUnknown = () => {
    const result = evaluate();
    assert.equal(result.comparison.matched, 1);
    assert.equal(result.comparison.overall, null);
    assert.equal(result.comparison.byModel['gpt-6.2-sol'].candidate.measured, 2);
    assert.equal(result.comparison.byModel['gpt-6.2-sol'].reduction, null);
    assert.equal(result.usage.byModel['non-ai-ci'], undefined);
    assert.equal(result.usage.byModel.unknown.total.total, 0);
  };
  ci.verified = true;
  checkUnknown();
  Object.assign(ci, { model: 'unrecognized-model', modelEvidence: key('saved-model-proof'),
    effort: 'high', speed: 'standard' });
  checkUnknown();
  ci.verified = false;
  checkUnknown();
  ci.verified = true;
  ci.model = 'gpt-6.2-sol';
  const recognized = evaluate();
  assert.equal(recognized.comparison.matched, 1);
  assert.equal(recognized.usage.byModel.unknown, undefined);
  assert.equal(recognized.usage.byModel['non-ai-ci'], undefined);
});


test('Astra replacement requires an Astra trial before acceptance', () => {
  const records = matched();
  for (const record of records) {
    const { measurement, work } = record;
    measurement.arm = measurement.arm === 'A' ? 'B' : 'B63';
    measurement.attempts[0].effort = 'high';
    reserve(work, { id: 'astra', role: 'worker', agent: 'astra-worker' }, measurement.acceptedAt);
    settle(work, 'astra', 'completed', measurement.acceptedAt);
    measurement.attempts.push({
      id: 'astra', targetId: supportTarget, verified: true, modelEvidence: key('astra-proof'),
      model: measurement.arm === 'B' ? 'gpt-6.2-astra' : 'gpt-6.3-astra', speed: 'standard', effort: 'high',
      usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
    });
  }
  const evaluate = () => observeTeam({ ...input(records),
    comparison: { ...plan, base: 'B', candidate: 'B63' } }).comparison;
  const evidenceOnly = evaluate();
  assert.equal(evidenceOnly.matched, 0);
  assert.equal(evidenceOnly.overall.base.median, 100);
  assert.equal(evidenceOnly.overall.reduction, null);
  assert.equal(evidenceOnly.overallReason, 'insufficient-matched-coverage');
  for (const record of records) {
    record.work.attempts[1].started -= 5;
    record.measurement.attempts[1].usage.rows = [
      { id: key(record.work.workId + '-astra'), at: 143, counts: counts(5, 0, 5) },
    ];
  }
  const realWork = evaluate();
  assert.equal(realWork.matched, 2);
  assert.equal(realWork.overallReason, 'no-common-aggregate-unit');
});

test('a regression on both arms stays visible alongside increased interventions', () => {
  const records = matched();
  for (const record of records.slice(0, 2)) {
    Object.assign(record.measurement.quality, { regressions: 1, severity: 'minor' });
  }
  records[1].measurement.interventions = 1;
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const shared = evaluate();
  assert.equal(shared.comparison.quality, 'regression-present');
  assert.equal(shared.comparison.regressionsPresent, true);
  assert.equal(shared.comparison.sharedRegression, true);
  assert.equal(shared.comparison.adverseEvidence.length, 2);
  assert.equal(shared.candidate, null);
  Object.assign(records[0].measurement.quality, { regressions: 0, severity: 'none' });
  const newlyAdverse = evaluate();
  assert.equal(newlyAdverse.comparison.quality, 'worsened');
  assert.equal(newlyAdverse.comparison.regressionsPresent, true);
  assert.equal(newlyAdverse.comparison.sharedRegression, false);
  assert.ok(newlyAdverse.candidate);
});

test('malformed quality input is rejected and omitted quality is missing', () => {
  const records = matched();
  records[3].measurement.interventions = 1;
  const evaluate = () => ({ ...input(records), comparison: plan });
  for (const value of ['failed', null, [], false]) {
    records[1].measurement.quality = value;
    const result = spawnSync(process.execPath, [cli],
      { input: JSON.stringify(evaluate()), encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /failed|quality observation/);
  }
  delete records[1].measurement.quality;
  const missing = observeTeam(evaluate());
  assert.equal(missing.works.find(work => work.evidence.requiredChecks === null).evidence.followupMs, null);
  records[1].measurement.quality = { requiredChecks: 'failed' };
  const failed = observeTeam(evaluate());
  assert.equal(failed.comparison.quality, 'gate-failed');
  assert.equal(failed.candidate, null);
});


test('an evidence-only delegate cannot compensate for a different model in actual work', () => {
  const records = matched();
  const workModel = 'gpt-6-luna';
  const evidenceModel = 'gpt-6.1-terra';
  for (const { work, measurement } of records) {
    for (const [id, model, start, end, rows] of [
      ['work', workModel, 112, 130, [{ id: key(work.workId + '-delegate'), at: 120, counts: counts(7, 0, 3) }]],
      ['evidence', evidenceModel, measurement.acceptedAt, measurement.acceptedAt, []],
    ]) {
      reserve(work, { id, role: 'worker', task: id, agent: 'delegate' }, start);
      settle(work, id, 'completed', end);
      measurement.attempts.push({
        id, targetId: supportTarget, verified: true, modelEvidence: key(work.workId + id + '-proof'),
        model, speed: 'standard', effort: 'high',
        usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows },
      });
    }
  }
  records[1].measurement.interventions = 1;
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const expected = evaluate();
  assert.equal(expected.comparison.matched, 2);
  assert.equal(expected.comparison.byModel['gpt-6.2-sol'].reduction, 0.3);
  assert.ok(expected.candidate);
  records[1].measurement.attempts[1].model = evidenceModel;
  records[1].measurement.attempts[2].model = workModel;
  const swapped = evaluate();
  assert.equal(swapped.comparison.matched, 1);
  assert.equal(swapped.comparison.quality, 'unconfirmed');
  assert.equal(swapped.comparison.byModel['gpt-6.2-sol'].reduction, null);
  assert.equal(swapped.candidate, null);
});

test('resolved severity alone is not evidence of a regression or reopening', () => {
  const records = matched();
  for (const record of records) {
    Object.assign(record.measurement.quality, { severity: 'major', unresolvedMajor: false, regressions: 0, reopened: 0 });
  }
  records[1].measurement.interventions = 1;
  const result = observeTeam({ ...input(records), comparison: plan });
  assert.equal(result.comparison.quality, 'worsened');
  assert.equal(result.comparison.regressionsPresent, false);
  assert.equal(result.comparison.sharedRegression, false);
  assert.ok(result.candidate);
});


test('candidate blockers retain adverse observations from other matched work', () => {
  const records = matched();
  records[3].measurement.interventions = 3;
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const normal = evaluate();
  assert.equal(normal.comparison.adverseEvidence.length, 2);
  assert.ok(normal.candidate);
  const quality = records[0].measurement.quality;
  quality.requiredChecks = 'failed';
  const failed = evaluate();
  assert.equal(failed.comparison.quality, 'gate-failed');
  assert.equal(failed.candidate, null);
  assert.deepEqual(failed.comparison.adverseEvidence, normal.comparison.adverseEvidence);
  assert.deepEqual(failed.comparison.cohorts[0].adverseEvidence, normal.comparison.adverseEvidence);
  quality.requiredChecks = 'passed';
  quality.unresolvedMajor = true;
  const unresolved = evaluate();
  assert.equal(unresolved.comparison.quality, 'regression-present');
  assert.equal(unresolved.candidate, null);
  assert.deepEqual(unresolved.comparison.adverseEvidence, normal.comparison.adverseEvidence);
});

test('period workload and comparison coverage can be certified separately', () => {
  const records = matched();
  records[1].measurement.interventions = 1;
  const request = input(records);
  const baseline = observeTeam({ ...request, comparison: plan });
  assert.equal(baseline.comparison.overall.reduction, 0.3);
  assert.ok(baseline.candidate);
  const incompleteComparison = observeTeam({ ...request, comparison: { ...plan, inventoryComplete: false } });
  assert.deepEqual(incompleteComparison.usage, baseline.usage);
  assert.equal(incompleteComparison.comparison.overall.reduction, null);
  assert.deepEqual(incompleteComparison.comparison.adverseEvidence, baseline.comparison.adverseEvidence);
  assert.equal(incompleteComparison.candidate, null);
  const incompletePeriod = observeTeam({ ...request, inventoryComplete: false,
    comparison: { ...plan, inventoryComplete: true } });
  assert.equal(incompletePeriod.usage.total, null);
  assert.equal(incompletePeriod.comparison.overall.reduction, 0.3);
  assert.equal(incompletePeriod.candidate.key, baseline.candidate.key);
  assert.throws(() => observeTeam({ ...request, comparison: { ...plan, inventoryComplete: 'true' } }),
    /invalid comparison plan/);
});

test('a candidate requires known major-finding status for its matched pair', () => {
  const records = matched();
  records[1].measurement.interventions = 1;
  const quality = records[1].measurement.quality;
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const normal = evaluate();
  assert.ok(normal.candidate);
  delete quality.severity;
  delete quality.unresolvedMajor;
  const unresolvedStatus = evaluate();
  assert.equal(unresolvedStatus.comparison.quality, 'worsened');
  assert.deepEqual(unresolvedStatus.comparison.adverseEvidence, normal.comparison.adverseEvidence);
  assert.equal(unresolvedStatus.candidate, null);
  records[3].measurement.interventions = 2;
  const anotherPair = evaluate();
  assert.ok(anotherPair.candidate);
  assert.notEqual(anotherPair.candidate.key, normal.candidate.key);
  records[3].measurement.interventions = 0;
  quality.unresolvedMajor = false;
  assert.equal(evaluate().candidate.key, normal.candidate.key);
});

test('regressions confirmed in shorter tracking windows still block a separate candidate', () => {
  const records = matched();
  records[3].measurement.interventions = 3;
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const normal = evaluate();
  assert.ok(normal.candidate);
  for (const record of records.slice(0, 2)) {
    Object.assign(record.measurement.quality, { followupMs: 100, regressions: 1, severity: 'minor' });
  }
  const existing = evaluate();
  assert.equal(existing.comparison.quality, 'regression-present');
  assert.equal(existing.comparison.regressionsPresent, true);
  assert.equal(existing.comparison.sharedRegression, true);
  assert.deepEqual(existing.comparison.adverseEvidence, normal.comparison.adverseEvidence);
  assert.equal(existing.candidate, null);
});


test('a candidate key identifies one adverse pair regardless of other pairs in scope', () => {
  const records = matched();
  records[1].measurement.interventions = 1;
  const extra = [makeRecord('a-3', 80, 20), makeRecord('b-3', 56, 14, 'B')];
  extra[1].measurement.match = extra[0].measurement.match;
  extra[1].measurement.interventions = 2;
  const evaluate = (works, scope) => observeTeam({ ...input(works), scopeId: key(scope), comparison: plan });
  const first = evaluate(records, 'first-project');
  const second = evaluate([...records.slice(2), ...extra], 'second-project');
  const expanded = evaluate([...records, ...extra], 'all-projects');
  assert.equal(expanded.comparison.adverseEvidence.length, 4);
  assert.notEqual(first.candidate.key, second.candidate.key);
  const selected = [first, second].find(report => report.candidate.key === expanded.candidate.key);
  assert.ok(selected);
  assert.deepEqual(expanded.candidate.evidence.slice(1), selected.candidate.evidence.slice(1));
  assert.equal(expanded.candidate.evidence.length, 3);
});


test('zero-use trials cannot compensate for speed changes on token-consuming trials', () => {
  const records = matched();
  for (const { work, measurement } of records) {
    reserve(work, { id: 'secondary-parent', role: 'parent', task: 'secondary-parent', agent: 'team-lead' }, 110);
    settle(work, 'secondary-parent', 'completed', 140);
    measurement.attempts.push({
      ...measurement.attempts[0], id: 'secondary-parent', speed: 'fast',
      activeMs: null, waitingMs: null, usage: { ...measurement.attempts[0].usage, rows: [] },
    });
  }
  const evaluateReport = () => observeTeam({ ...input(records), comparison: plan });
  const evaluate = () => evaluateReport().comparison;
  assert.equal(evaluate().overall.reduction, 0.3);
  for (const { measurement } of records.filter(record => record.measurement.arm === 'B')) {
    measurement.attempts[0].speed = 'fast';
    measurement.attempts[1].speed = 'standard';
  }
  const changedSpeed = evaluate();
  assert.equal(changedSpeed.matched, 0);
  assert.equal(changedSpeed.unmatched, 4);
  assert.equal(changedSpeed.settingsMismatch, 2);
  assert.equal(changedSpeed.overall.base.median, 100);
  assert.equal(changedSpeed.overall.candidate.median, 70);
  assert.equal(changedSpeed.overall.reduction, null);
  assert.equal(changedSpeed.overall.reason, 'different-metered-settings');
  records[1].measurement.interventions = 1;
  for (const { measurement } of records.filter(record => record.measurement.arm === 'A')) {
    measurement.attempts[0].usage.complete = false;
  }
  const incomplete = evaluateReport();
  assert.equal(incomplete.comparison.settingsMismatch, 2);
  assert.equal(incomplete.comparison.overall.reason, 'different-metered-settings');
  assert.equal(incomplete.candidate, null);
  assert.equal(incomplete.comparison.adverseEvidence.length, 2);
  for (const { measurement } of records.slice(0, 2)) {
    const attempt = measurement.attempts[0];
    const saved = attempt.usage;
    attempt.usage = { ...saved, rows: [], complete: false };
    const oneSided = evaluateReport();
    assert.equal(oneSided.comparison.settingsMismatch, 2);
    assert.equal(oneSided.comparison.overall.reason, 'different-metered-settings');
    assert.equal(oneSided.candidate, null);
    assert.deepEqual(oneSided.comparison.adverseEvidence, incomplete.comparison.adverseEvidence);
    attempt.usage = saved;
  }
  for (const { measurement } of records) measurement.attempts[1].usage.complete = false;
  const possibleOverlap = evaluateReport();
  assert.equal(possibleOverlap.comparison.settingsMismatch, 0);
  assert.equal(possibleOverlap.comparison.overall.reason, 'missing-comparable-usage');
  assert.ok(possibleOverlap.candidate);
  for (const { measurement } of records) {
    measurement.attempts[0].usage.complete = true;
    measurement.attempts[1].usage.complete = true;
    if (measurement.arm === 'B') measurement.attempts[0].usage.rows = [];
  }
  assert.equal(evaluate().overall.reduction, 1);
});


test('a single measured count can establish positive usage for comparison settings', () => {
  const records = matched();
  records[1].measurement.interventions = 1;
  for (const { work, measurement } of records) {
    reserve(work, { id: 'worker', role: 'worker', agent: 'delegate' }, 112);
    settle(work, 'worker', 'completed', 140);
    measurement.attempts.push({
      id: 'worker', targetId: supportTarget, verified: true, speed: 'standard',
      model: 'gpt-6.1-terra', effort: 'high', modelEvidence: key(work.workId + '-worker-model'),
      usage: { mode: 'events', scope: 'exclusive', source: 'approved-record', complete: true,
        rows: measurement.arm === 'A' ? [{ id: key(work.workId + '-partial-input'), at: 120,
          counts: counts(7, null, null) }] : [] },
    });
  }
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const mismatched = evaluate();
  assert.equal(mismatched.comparison.settingsMismatch, 2);
  assert.equal(mismatched.comparison.overallReason, 'different-metered-settings');
  assert.equal(mismatched.candidate, null);
  assert.equal(mismatched.comparison.adverseEvidence.length, 2);
  for (const measured of [counts(null, null, 7), counts(null, 7, 0), { ...counts(0, null, null), reasoning: 7 }]) {
    for (const { measurement } of records.filter(record => record.measurement.arm === 'A')) {
      measurement.attempts[1].usage.rows[0].counts = measured;
    }
    const report = evaluate();
    assert.equal(report.comparison.settingsMismatch, 2);
    assert.equal(report.candidate, null);
    assert.equal(report.usage.total, null);
  }
  for (const { measurement } of records.filter(record => record.measurement.arm === 'B')) {
    measurement.attempts[1].usage.complete = false;
  }
  const unknown = evaluate();
  assert.equal(unknown.comparison.settingsMismatch, 0);
  assert.equal(unknown.comparison.byModel['gpt-6.2-sol'].reason, 'missing-comparable-usage');
  assert.ok(unknown.candidate);
});

test('the Astra version comparison cannot hide another change in actual settings', () => {
  const records = matched();
  for (const { work, measurement } of records) {
    measurement.arm = measurement.arm === 'A' ? 'B' : 'B63';
    measurement.attempts[0].effort = 'high';
    const model = measurement.arm === 'B' ? 'gpt-6.2-astra' : 'gpt-6.3-astra';
    for (const speed of ['standard', 'fast']) {
      reserve(work, { id: speed, role: 'worker', task: speed, agent: 'astra-worker' }, 110);
      settle(work, speed, 'completed', 139);
      const rows = speed === 'standard'
        ? [{ id: key(work.workId + '-astra-usage'), at: 120, counts: counts(8, 0, 2) }] : [];
      measurement.attempts.push({
        id: speed, targetId: supportTarget, verified: true, modelEvidence: key(work.workId + speed),
        model, speed, effort: 'high', usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows },
      });
    }
  }
  records[1].measurement.interventions = 1;
  const evaluate = () => observeTeam({ ...input(records),
    comparison: { ...plan, base: 'B', candidate: 'B63' } });
  const aligned = evaluate();
  assert.equal(aligned.comparison.matched, 2);
  assert.equal(aligned.comparison.byModel['gpt-6.2-sol'].reduction, 0.3);
  assert.ok(aligned.candidate);
  for (const { measurement } of records.filter(record => record.measurement.arm === 'B63')) {
    [measurement.attempts[1].usage.rows, measurement.attempts[2].usage.rows] =
      [measurement.attempts[2].usage.rows, measurement.attempts[1].usage.rows];
  }
  const mismatched = evaluate();
  assert.equal(mismatched.comparison.matched, 0);
  assert.equal(mismatched.comparison.settingsMismatch, 2);
  assert.equal(mismatched.comparison.byModel['gpt-6.2-sol'].candidate.median, 70);
  assert.equal(mismatched.comparison.byModel['gpt-6.2-sol'].reduction, null);
  assert.equal(mismatched.comparison.overallReason, 'different-metered-settings');
  assert.equal(mismatched.comparison.quality, 'unconfirmed');
  assert.deepEqual(mismatched.comparison.adverseEvidence, aligned.comparison.adverseEvidence);
  assert.equal(mismatched.candidate, null);
});


test('configured speed mismatch keeps measured totals and adverse evidence for the paired records', () => {
  const records = matched();
  records[1].measurement.interventions = 1;
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const aligned = evaluate();
  assert.ok(aligned.candidate);
  records[1].measurement.attempts[0].speed = 'fast';
  const changed = evaluate();
  assert.equal(changed.comparison.matched, 1);
  assert.equal(changed.comparison.settingsMismatch, 1);
  assert.equal(changed.comparison.unmatched, 2);
  assert.equal(changed.comparison.overall.candidate.measured, 2);
  assert.equal(changed.comparison.overall.candidate.median, 70);
  assert.equal(changed.comparison.overall.reduction, null);
  assert.equal(changed.comparison.overallReason, 'different-metered-settings');
  assert.equal(changed.comparison.quality, 'unconfirmed');
  assert.deepEqual(changed.comparison.adverseEvidence, aligned.comparison.adverseEvidence);
  assert.equal(changed.candidate, null);
});

test('CLI preserves missing cumulative snapshots for period-specific measurement', () => {
  const record = makeRecord();
  const source = record.measurement.attempts[0].usage = {
    source: 'codex-counter', scope: 'exclusive', mode: 'cumulative', complete: true,
    rows: [
      { id: key('valid-counter'), from: 110, to: 135, before: counts(0, 0, 0),
        after: counts(8, 1, 4), sameGeneration: true },
      { id: key('unknown-start'), from: null, to: 107, before: null, after: counts(0, 0, 0), sameGeneration: true },
      { id: key('unknown-end'), from: 138, before: counts(8, 1, 4), sameGeneration: true },
    ],
  };
  const evaluate = () => spawnSync(process.execPath, [cli],
    { input: JSON.stringify(input([record], { start: 110, end: 135 })), encoding: 'utf8' });
  const outside = evaluate();
  assert.equal(outside.status, 0);
  const observed = JSON.parse(outside.stdout);
  assert.equal(observed.usage.observed.total, 12);
  assert.equal(observed.usage.total, null);
  assert.ok(observed.usage.reasons.includes('invalid_row'));
  assert.equal(observed.works[0].trials[0].usage.observationKeys.length, 1);
  source.rows[1].to = 115;
  const inside = evaluate();
  assert.equal(inside.status, 0);
  assert.equal(JSON.parse(inside.stdout).usage.observed, null);
  source.rows[1].before = 'malformed';
  assert.equal(evaluate().status, 2);
});


test('incomplete trial evidence cannot remove observations from a confirmed acceptance pair', () => {
  const records = matched();
  for (const { work, measurement } of records) {
    reserve(work, { id: 'support', role: 'worker', agent: 'support' }, measurement.acceptedAt);
    settle(work, 'support', 'completed', measurement.acceptedAt);
    measurement.attempts.push({
      id: 'support', targetId: supportTarget, verified: true, modelEvidence: key(work.workId + '-support'),
      model: 'gpt-6.1-terra', effort: 'high', speed: 'standard',
      usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
    });
  }
  records[1].measurement.interventions = 1;
  const evaluate = (all = records) => observeTeam({ ...input(all), comparison: plan });
  const aligned = evaluate();
  assert.ok(aligned.candidate);
  const affected = records[1].measurement;
  delete affected.attempts[1].targetId;
  const missingTarget = evaluate();
  assert.equal(missingTarget.comparison.matched, 1);
  assert.equal(missingTarget.comparison.overall.candidate.measured, 2);
  assert.equal(missingTarget.comparison.overall.candidate.median, 70);
  assert.equal(missingTarget.comparison.overall.reduction, null);
  assert.deepEqual(missingTarget.comparison.adverseEvidence, aligned.comparison.adverseEvidence);
  assert.equal(missingTarget.candidate, null);
  affected.attempts[1].targetId = supportTarget;
  affected.inventoryComplete = false;
  const missingInventory = evaluate();
  assert.equal(missingInventory.comparison.matched, 1);
  assert.equal(missingInventory.comparison.overall.candidate.missing, 1);
  assert.deepEqual(missingInventory.comparison.adverseEvidence, aligned.comparison.adverseEvidence);
  assert.equal(missingInventory.candidate, null);

  const otherCohort = [makeRecord('alternate-a-1'), makeRecord('alternate-b-1', 70, 10, 'B'),
    makeRecord('alternate-a-2'), makeRecord('alternate-b-2', 70, 10, 'B')];
  for (const record of otherCohort) record.measurement.category = 'harness';
  otherCohort[1].measurement.match = otherCohort[0].measurement.match;
  otherCohort[3].measurement.match = otherCohort[2].measurement.match;
  otherCohort[1].measurement.interventions = 1;
  assert.ok(evaluate([...records, ...otherCohort]).candidate);
  for (const record of records.slice(0, 2)) record.measurement.quality.regressions = 1;
  const sharedRegression = evaluate([...records, ...otherCohort]);
  assert.equal(sharedRegression.comparison.sharedRegression, true);
  assert.equal(sharedRegression.comparison.quality, 'regression-present');
  assert.equal(sharedRegression.candidate, null);
});


test('an unbound trial quarantines only the attribution of that model', () => {
  const records = matched();
  for (const record of records) {
    addFailure(record);
    Object.assign(record.measurement.attempts[1], {
      model: 'gpt-6.2-astra', verified: true, modelEvidence: key('worker-proof'), effort: 'high', speed: 'standard',
    });
  }
  const unbound = records[1].measurement.attempts[1];
  delete unbound.targetId;
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const report = evaluate();
  const lifetime = report.works.find(work => work.acceptedLifetimeUsage.unattributed.trials === 1).acceptedLifetimeUsage;
  assert.equal(lifetime.total, null);
  assert.equal(lifetime.byModel['gpt-6.2-sol'].total.total, 70);
  assert.equal(lifetime.byModel['gpt-6.2-astra'].total, null);
  assert.equal(report.usage.byModel['gpt-6.2-sol'].total.total, 340);
  const models = report.comparison.byModel;
  assert.equal(models['gpt-6.2-sol'].candidate.measured, 2);
  assert.equal(models['gpt-6.2-sol'].candidate.median, 70);
  assert.equal(models['gpt-6.2-sol'].reduction, null);
  assert.equal(models['gpt-6.2-astra'].candidate.missing, 1);
  unbound.model = 'gpt-6.2-sol';
  for (const field of ['speed', 'effort']) {
    const value = unbound[field];
    delete unbound[field];
    const affected = evaluate().comparison.byModel['gpt-6.2-sol'];
    assert.equal(affected.candidate.measured, 1);
    assert.equal(affected.candidate.missing, 1);
    unbound[field] = value;
  }
});


test('measured operator burden remains visible when follow-up is incomplete', () => {
  const records = matched();
  records[1].measurement.interventions = 3;
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const baseline = evaluate();
  assert.ok(baseline.candidate);
  for (const followupMs of [null, 500]) {
    records[1].measurement.quality.followupMs = followupMs;
    const tracked = evaluate();
    assert.equal(tracked.comparison.quality, 'unconfirmed');
    assert.deepEqual(tracked.comparison.adverseEvidence, baseline.comparison.adverseEvidence);
    assert.equal(tracked.candidate, null);
  }
  records[3].measurement.transcriptions = 2;
  const distinct = evaluate();
  assert.equal(distinct.comparison.adverseEvidence.length, 4);
  assert.ok(distinct.candidate);
  assert.notEqual(distinct.candidate.key, baseline.candidate.key);
  assert.ok(distinct.candidate.evidence.slice(1).every(id => !baseline.candidate.evidence.includes(id)));
});


test('stage time preserves measured phase subtotals and trial coverage independently', () => {
  const record = makeRecord();
  for (const [id, measurements] of [['active-only', { activeMs: 8 }], ['waiting-only', { waitingMs: 5 }]]) {
    reserve(record.work, { id, role: 'parent', task: id, agent: 'team-lead' }, 112);
    settle(record.work, id, 'completed', 132);
    record.measurement.attempts.push({ id, targetId: supportTarget, ...measurements });
  }
  const result = observeTeam(input([record]));
  const work = result.works[0];
  const phase = work.stages.parent;
  assert.equal(phase.activeMs, null);
  assert.equal(phase.waitingMs, null);
  assert.equal(phase.activeObservedMs, 28);
  assert.equal(phase.waitingObservedMs, 20);
  assert.equal(phase.activeMissing, 1);
  assert.equal(phase.waitingMissing, 1);
  assert.equal(result.stages.parent.activeObservedMs, 28);
  assert.deepEqual(work.trials.map(trial => [trial.activeMs, trial.waitingMs]), [[8, null], [20, 15], [null, 5]]);
  const clipped = observeTeam(input([record], { start: 110, end: 150 }));
  assert.equal(clipped.stages.parent.activeObservedMs, 8);
  assert.equal(clipped.stages.parent.waitingObservedMs, 5);
  assert.equal(clipped.stages.parent.activeMissing, 2);
  assert.equal(clipped.stages.parent.waitingMissing, 2);
});


test('unknown trial inventory holds exact phase totals without erasing recorded durations', () => {
  const record = makeRecord();
  record.measurement.inventoryComplete = false;
  const evaluate = complete => observeTeam({ ...input([record]), inventoryComplete: complete });
  const check = (phase, allowed) => {
    assert.equal(phase.inventoryComplete, allowed);
    assert.equal(phase.elapsedInPeriodMs, allowed ? 35 : null);
    assert.equal(phase.elapsedObservedMs, 35);
    assert.equal(phase.activeMs, allowed ? 20 : null);
    assert.equal(phase.activeObservedMs, 20);
    assert.equal(phase.waitingMs, allowed ? 15 : null);
    assert.equal(phase.waitingObservedMs, 15);
    assert.equal(phase.activeMissing, 0);
    assert.equal(phase.waitingMissing, 0);
  };
  const partial = evaluate(false);
  check(partial.stages.parent, false);
  check(partial.works[0].stages.parent, false);
  record.measurement.inventoryComplete = true;
  const workOnly = evaluate(false);
  check(workOnly.stages.parent, false);
  check(workOnly.works[0].stages.parent, true);
  record.measurement.inventoryComplete = false;
  const complete = evaluate(true);
  check(complete.stages.parent, true);
  check(complete.works[0].stages.parent, true);
});


test('accepted lifetime usage carries provenance from the day the work ran', () => {
  const record = makeRecord();
  const day1 = observeTeam(input([record], { start: 100, end: 140 }));
  const day2 = observeTeam(input([record], { start: 140, end: 150 }));
  const firstDayKeys = day1.works[0].trials[0].usage.observationKeys;
  assert.equal(firstDayKeys.length, 1);
  assert.deepEqual(day1.usage.observationKeys, firstDayKeys);
  assert.equal(day2.works[0].accepted, true);
  assert.deepEqual(day2.works[0].trials, []);
  assert.deepEqual(day2.usage.observationKeys, []);
  assert.equal(day2.works[0].acceptedLifetimeUsage.total.total, 120);
  assert.deepEqual(day2.works[0].acceptedLifetimeUsage.observationKeys, firstDayKeys);
});


test('target-unconfirmed usage keeps its own provenance in the acceptance period', () => {
  const record = makeRecord();
  addFailure(record);
  delete record.measurement.attempts[1].targetId;
  const day1 = observeTeam(input([record], { start: 100, end: 140 }));
  const day2 = observeTeam(input([record], { start: 140, end: 150 }));
  const first = day1.usage.unattributed;
  const received = day2.works[0].acceptedLifetimeUsage;
  assert.equal(first.observed.total, 30);
  assert.equal(first.observationKeys.length, 1);
  assert.deepEqual(first.observationKeys, day1.works[0].trials.find(trial => trial.role === 'worker').usage.observationKeys);
  assert.deepEqual(day2.works[0].trials, []);
  assert.equal(received.total, null);
  assert.equal(received.unattributed.observed.total, 30);
  assert.deepEqual(received.unattributed.observationKeys, first.observationKeys);
  assert.ok(received.observationKeys.every(key => !first.observationKeys.includes(key)));
  assert.deepEqual(received.byModel['gpt-6.2-sol'].observationKeys, received.observationKeys);
});

test('complete zero-use CI accepts documented sources but keeps invalid coverage unknown', () => {
  const records = matched();
  for (const record of records) record.measurement.external = [{
    id: 'ci', role: 'ci', state: 'completed', started: 140, ended: 144, targetId: supportTarget,
    usage: { source: 'codex-turn', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
  }];
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  const documented = evaluate();
  assert.equal(documented.usage.byModel['non-ai-ci'].total.total, 0);
  assert.equal(documented.comparison.matched, 2);
  assert.equal(documented.comparison.overall.reduction, 0.3);
  const affected = records[0].measurement.external[0].usage;
  affected.source = 'unrecognized';
  const unrecognized = evaluate();
  assert.equal(unrecognized.comparison.matched, 1);
  assert.equal(unrecognized.usage.byModel.unknown.total, null);
  affected.source = 'codex-turn';
  affected.completeThrough = 143;
  const incomplete = evaluate();
  assert.equal(incomplete.comparison.matched, 1);
  assert.equal(incomplete.usage.byModel.unknown.total, null);
});


test('only the comparison plan owning a paired reference includes its work', () => {
  const main = matched();
  main[1].measurement.interventions = 1;
  const other = [];
  for (const suffix of ['1', '2']) {
    const base = makeRecord('other-b-' + suffix, 80, 20, 'B');
    const next = makeRecord('other-b63-' + suffix, 56, 14, 'B63');
    next.measurement.match = base.measurement.match;
    for (const record of [base, next]) {
      addFailure(record);
      Object.assign(record.measurement.attempts[1], { verified: true, modelEvidence: key(record.work.workId),
        model: record.measurement.arm === 'B' ? 'gpt-6.2-astra' : 'gpt-6.3-astra', speed: 'standard', effort: 'high' });
    }
    other.push(base, next);
  }
  const records = [...main, ...other];
  const result = observeTeam({ ...input(records), comparison: plan });
  assert.equal(result.comparison.matched, 2);
  assert.equal(result.comparison.unmatched, 0);
  assert.equal(result.comparison.overall.reduction, 0.3);
  assert.ok(result.candidate);
  const astraComparison = { ...plan, base: 'B', candidate: 'B63' };
  const astra = observeTeam({ ...input(records), comparison: astraComparison });
  assert.equal(astra.comparison.matched, 2);
  assert.equal(astra.comparison.unmatched, 0);
  assert.equal(astra.comparison.byModel['gpt-6.2-sol'].reduction, 0.3);
  other[1].measurement.arm = null;
  const incomplete = observeTeam({ ...input(records), comparison: plan });
  assert.equal(incomplete.comparison.overall.reduction, null);
  assert.equal(incomplete.comparison.unassigned, 1);
});

test('an explicit CI model verification failure cannot count as absence of a model record', () => {
  const records = matched();
  const ci = {
    id: 'ci', role: 'ci', state: 'completed', started: 140, ended: 144, targetId: supportTarget,
    usage: { source: 'codex-turn', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
  };
  records[1].measurement.external = [ci];
  const evaluate = () => ({ ...input(records), comparison: plan });
  assert.equal(observeTeam(evaluate()).comparison.matched, 2);
  for (const value of [false, null]) {
    ci.verified = value;
    const result = observeTeam(evaluate());
    assert.equal(result.comparison.matched, 1);
    assert.equal(result.comparison.byModel['gpt-6.2-sol'].reduction, null);
    assert.equal(result.usage.byModel.unknown.total.total, 0);
    assert.equal(result.usage.byModel['non-ai-ci'], undefined);
  }
  ci.verified = 'false';
  const invalid = spawnSync(process.execPath, [cli], { input: JSON.stringify(evaluate()), encoding: 'utf8' });
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
});


test('an unconfirmed other-plan reference cannot hide a known gate failure', () => {
  const main = matched();
  main[1].measurement.interventions = 1;
  const baseline = makeRecord('other-plan-b', 80, 20, 'B');
  const candidate = makeRecord('other-plan-b63', 56, 14, 'B63');
  candidate.measurement.match = baseline.measurement.match;
  baseline.measurement.quality.requiredChecks = 'failed';
  const evaluate = () => observeTeam({ ...input([...main, baseline, candidate]), comparison: plan });
  assert.equal(evaluate().comparison.overall.reduction, 0.3);
  assert.ok(evaluate().candidate);
  const alterations = [['category', 'harness'], ['category', null], ['difficulty', 'specified'],
    ['acceptedTarget', key('unconfirmed-other-target')], ['acceptedAt', 205]];
  for (const [attribute, changed] of alterations) {
    const original = candidate.measurement[attribute];
    candidate.measurement[attribute] = changed;
    const result = evaluate();
    assert.equal(result.comparison.quality, 'gate-failed');
    assert.equal(result.comparison.overall.reduction, null);
    assert.equal(result.candidate, null);
    candidate.measurement[attribute] = original;
  }
});


test('an explicit null model field prevents certifying an empty CI record as non-AI', () => {
  const records = matched();
  const ci = {
    id: 'ci', role: 'ci', state: 'completed', started: 140, ended: 144, targetId: supportTarget,
    usage: { source: 'codex-turn', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
  };
  records[1].measurement.external = [ci];
  const evaluate = () => observeTeam({ ...input(records), comparison: plan });
  assert.equal(evaluate().comparison.matched, 2);
  for (const field of ['model', 'modelEvidence', 'effort', 'speed']) {
    ci[field] = null;
    const result = evaluate();
    assert.equal(result.comparison.matched, 1);
    assert.equal(result.usage.byModel.unknown.total.total, 0);
    assert.equal(result.usage.byModel['non-ai-ci'], undefined);
    delete ci[field];
  }
});


test('CLI uses authorized generation keys for cumulative overlaps without exposing them', () => {
  const first = makeRecord('counter-first');
  const second = makeRecord('counter-second');
  const generation = key('verified-native-generation');
  const writeUsage = (record, id, from, to, before, after, counterGeneration) => {
    record.measurement.attempts[0].usage = { source: 'codex-counter', scope: 'exclusive',
      mode: 'cumulative', complete: false, rows: [
        { id: key(id), from, to, sameGeneration: true, counterGeneration,
          before: counts(before, 0, 0), after: counts(after, 0, 0) },
      ],
    };
  };
  writeUsage(first, 'first', 105, 125, 0, 20, generation);
  writeUsage(second, 'second', 120, 140, 15, 35, generation);
  const execute = () => {
    const value = spawnSync(process.execPath, [cli], { input: JSON.stringify(input([first, second])), encoding: 'utf8' });
    assert.equal(value.status, 0, value.stderr);
    assert.ok(!value.stdout.includes(generation));
    return JSON.parse(value.stdout).usage;
  };
  const conflict = execute();
  assert.equal(conflict.observed, null);
  assert.ok(conflict.reasons.includes('overlap'));
  second.measurement.attempts[0].usage.rows[0].counterGeneration = key('another-generation');
  assert.equal(execute().observed.total, 40);
});


test('CLI rejects a non-boolean generation flag on a partially dated row', () => {
  const record = makeRecord('counter-bad-flag');
  record.measurement.attempts[0].usage = { source: 'codex-counter', scope: 'exclusive',
    mode: 'cumulative', complete: true, rows: [
      { id: key('counter-full'), from: 105, to: 140, sameGeneration: true, before: counts(0, 0, 0), after: counts(30, 0, 0) },
      { id: key('counter-uncertain'), from: 120, sameGeneration: 'true', before: counts(15, 0, 0) },
    ] };
  const result = spawnSync(process.execPath, [cli], { input: JSON.stringify(input([record])), encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
});


test('CLI preserves an omitted continuity flag without inventing a reset', () => {
  const record = makeRecord('counter-no-inferred-reset');
  const attempt = record.measurement.attempts[0];
  const row = (name, from, to, before, after, sameGeneration) =>
    ({ id: key(name), from, to, before, after, sameGeneration });
  const marker = row('supplemental-range', 105, 125, counts(0, 0, 0), counts(14, null, 0));
  attempt.usage = { source: 'codex-counter', scope: 'exclusive', mode: 'cumulative', complete: true,
    rows: [
      row('first-range', 110, 125, counts(10, 8, 0), counts(14, null, 0), true),
      row('next-range', 125, 140, counts(14, null, 0), counts(26, 5, 0), true),
      marker,
    ],
  };
  const observe = () => {
    const result = spawnSync(process.execPath, [cli], { input: JSON.stringify(input([record])), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).usage;
  };
  assert.equal(observe().observed, null);
  marker.sameGeneration = false;
  assert.equal(observe().observed.total, 12);
});


test('legacy ledger target values do not override corroborated observation metadata', () => {
  const verified = observeTeam(input([makeRecord('legacy-target')])).works[0].trials[0].target;
  assert.ok(verified);
  for (const legacy of ['', 'a'.repeat(40)]) {
    const record = makeRecord('legacy-target');
    record.work.attempts[0].targetId = legacy;
    const received = observeTeam(input([record]));
    assert.equal(received.usage.total.total, 120);
    assert.equal(received.groups.product.accepted, 1);
    assert.equal(received.works[0].trials[0].target, verified);
    delete record.measurement.attempts[0].targetId;
    assert.equal(observeTeam(input([record])).works[0].trials[0].target, null);
  }
  const conflict = makeRecord('target-conflict');
  conflict.work.attempts[0].targetId = key('other-confirmed-target');
  assert.throws(() => observeTeam(input([conflict])), /trial target conflict/);
});

function operational(id, inputTokens, outputTokens) {
  const record = makeRecord(id, inputTokens, outputTokens);
  delete record.measurement.arm;
  delete record.measurement.match;
  record.measurement.acceptedTarget = key('target-' + id);
  record.measurement.attempts[0].targetId = record.measurement.acceptedTarget;
  return record;
}

test('ordinary work with distinct targets informs trends without affecting strict comparison or selection', () => {
  const pair = matched();
  pair[1].measurement.transcriptions = 2;
  const compare = records => observeTeam({ ...input(records), comparison: plan });
  const strict = compare(pair);
  assert.ok(strict.candidate);
  const a = operational('ordinary-a', 30, 10);
  const b = operational('ordinary-b', 50, 20);
  b.measurement.quality.requiredChecks = 'failed';
  b.measurement.interventions = 2;
  const uncertain = operational('ordinary-uncertain', 50, 20);
  delete uncertain.measurement.attempts[0].usage;
  delete uncertain.measurement.quality;
  const unaccepted = operational('unfinished');
  delete unaccepted.measurement.acceptedAt;
  unaccepted.measurement.outcome = 'stopped';
  const records = [...pair, a, b, uncertain, unaccepted, a];
  const report = compare(records);
  assert.deepEqual(report.comparison, strict.comparison);
  assert.deepEqual(report.candidate, strict.candidate);
  assert.deepEqual(compare(records.toReversed()), report);
  const { cohorts } = report.trends;
  assert.equal(cohorts.length, 1);
  assert.deepEqual(cohorts[0].outcomes, { accepted: 3, stopped: 1 });
  assert.deepEqual(cohorts[0].acceptedLifetimeTokens, { measured: 2, missing: 1, min: 40, median: 55, max: 70 });
  assert.deepEqual(cohorts[0].checks, { passed: 1, failed: 1, missing: 1 });
  assert.equal(cohorts[0].interventions.max, 2);
  const only = compare([a, b]);
  assert.equal(only.comparison.matched, 0);
  assert.equal(only.candidate, null);
  assert.equal(only.trends.cohorts[0].acceptedLifetimeTokens.median, 55);
  assert.doesNotMatch(JSON.stringify(only.trends), /reduction|candidate|maintained/);
});

test('CLI separates trend strata, unknown inputs, isolated runs and incomplete strict assignments', () => {
  const a = operational('baseline');
  const b = operational('same-class-other-category');
  b.measurement.category = 'harness';
  const c = operational('new-class');
  c.measurement.difficulty = 'shared-contract';
  const excluded = operational('isolated');
  excluded.measurement.isolated = true;
  const registration = makeRecord('no-arm');
  delete registration.measurement.arm;
  const other = makeRecord('no-match');
  delete other.measurement.match;
  const legacy = operational('legacy');
  delete legacy.measurement;
  const data = { ...input([a, b, c, excluded, registration, other, legacy]), inventoryComplete: false };
  const result = spawnSync(process.execPath, [cli], { input: JSON.stringify(data), encoding: 'utf8' });
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.comparison, null);
  assert.equal(report.trends.inventoryComplete, false);
  assert.deepEqual(report.trends.cohorts.map(row => [row.category, row.difficulty, row.outcomes]), [
    ['harness', 'bounded', { accepted: 1 }],
    ['product', 'bounded', { accepted: 1 }],
    ['product', 'shared-contract', { accepted: 1 }],
    ['unknown', 'unknown', { unknown: 1 }],
  ]);
  excluded.measurement.isolated = 'false';
  assert.throws(() => observeTeam(data), /isolation/);
});

test('trend counts each acceptance in its period only, retains later workload separately', () => {
  const work = operational('cross-period');
  work.measurement.acceptedAt = 150;
  const later = structuredClone(work.measurement.attempts[0]);
  later.id = 'followup';
  later.usage.rows[0] = { id: key('later'), at: 180, counts: counts(3, 1, 2) };
  reserve(work.work, { id: later.id, role: 'parent', agent: 'team-lead', task: 'followup' }, 160);
  settle(work.work, later.id, 'completed', 195);
  work.measurement.attempts.push(later);
  const view = (start, end) => observeTeam(input([work], { start, end }));
  assert.equal(view(100, 150).trends.cohorts[0].acceptedLifetimeTokens.measured, 0);
  assert.equal(view(150, 160).trends.cohorts[0].acceptedLifetimeTokens.median, 120);
  assert.deepEqual(view(160, 200).trends.cohorts, []);
  assert.equal(view(160, 200).usage.total.total, 5);
});

test('counter conflicts cannot release overlapping claims into daily, accepted or trend totals', () => {
  const counter = (id, rows, scope = 'exclusive') => {
    const record = operational(id);
    record.work.attempts[0].ended = 160;
    record.measurement.acceptedAt = 165;
    record.measurement.attempts[0].usage = { source: 'codex-counter', mode: 'cumulative', scope, complete: false, rows };
    return record;
  };
  const span = (name, from, to, value, counterGeneration) => ({
    id: key(name), from, to, sameGeneration: true, counterGeneration,
    before: counts(value, 0, 0), after: counts(value + to - from, 0, 0),
  });
  const point = { id: key('shared-point'), from: 130, before: counts(20, 0, 0) };
  const a = counter('left', [span('first', 110, 137, 0), point]);
  const b = counter('right', [span('second', 124, 151, 14), point]);
  const third = counter('extra', [{ ...point, from: 131 }], 'inclusive');
  const independent = operational('separate', 8, 1);
  const check = records => {
    const data = input([...records, independent]);
    const result = spawnSync(process.execPath, [cli], { input: JSON.stringify(data), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.usage.total, null);
    assert.equal(report.usage.observed.total, 9);
    assert.equal(report.usage.observationKeys.length, 1);
    assert.ok(report.usage.reasons.includes('overlap'));
    assert.deepEqual(report.works.flatMap(entry => entry.acceptedLifetimeUsage.observationKeys),
      report.usage.observationKeys);
    assert.equal(report.trends.cohorts[0].acceptedLifetimeTokens.measured, 1);
    assert.equal(report.candidate, null);
    assert.deepEqual(observeTeam(input(data.records.toReversed())), report);
  };
  check([a, b]);
  check([third, a, b]);
  const prior = span('prior', 110, 120, 0, key('epoch'));
  const next = span('next', 120, 140, 10);
  const sibling = counter('nested', [span('nested-span', 125, 135, 15, key('epoch'))]);
  check([counter('joined', [prior, { ...prior, before: counts(1, 0, 0) }, next]), sibling]);
});

test('repeated counter notifications use endpoint changes, never the last reported usage twice', () => {
  const record = operational('notifications');
  const trial = record.measurement.attempts[0];
  const snapshot = value => counts(value, 0, 0);
  const change = { id: key('first-notice'), from: 105, to: 130, sameGeneration: true,
    before: snapshot(100), after: snapshot(120) };
  const unchanged = { id: key('next-notice'), from: 130, to: 140, sameGeneration: true,
    before: snapshot(120), after: snapshot(120) };
  trial.usage = { source: 'codex-counter', scope: 'exclusive', mode: 'cumulative', complete: true,
    rows: [unchanged, change, unchanged] };
  const report = observeTeam(input([record]));
  assert.equal(report.usage.total.total, 20);
  assert.equal(report.works[0].acceptedLifetimeUsage.total.total, 20);
  const duplicate = operational('same-origin-event', 20, 0);
  duplicate.measurement.attempts[0].usage.rows[0].id = change.id;
  const disputed = observeTeam(input([record, duplicate]));
  assert.equal(disputed.usage.total, null);
  assert.ok(disputed.usage.reasons.includes('conflicting_id'));
  assert.ok(disputed.usage.observed === null || disputed.usage.observed.total === 0);
});

test('only independent generation evidence separates simultaneous claims in both projections', () => {
  const sample = (name, from, to, generation) => {
    const record = operational(name);
    const attempt = record.work.attempts[0];
    attempt.started = from;
    attempt.ended = to;
    record.measurement.acceptedAt = to + 1;
    const meta = record.measurement.attempts[0];
    delete meta.activeMs;
    delete meta.waitingMs;
    meta.usage = { source: 'codex-counter', mode: 'cumulative', scope: 'exclusive', complete: true,
      rows: [{ id: key(name), from, to, before: counts(from - 100, 0, 0), after: counts(to - 100, 0, 0),
        counterGeneration: key(generation), sameGeneration: true }] };
    return record;
  };
  const a = sample('outer', 100, 150, 'epoch-a');
  const b = sample('inner', 115, 145, 'epoch-b');
  const tail = sample('tail', 155, 162, 'epoch-c');
  const rows = a.measurement.attempts[0].usage.rows;
  const evaluate = () => observeTeam(input([tail, b, a]));
  assert.equal(evaluate().usage.total.total, 87);
  rows.push({ id: key('proof'), from: 125, before: counts(25, 0, 0), counterGeneration: key('epoch-b') });
  const held = evaluate();
  assert.equal(held.usage.observed.total, 7);
  assert.equal(held.trends.cohorts[0].acceptedLifetimeTokens.median, 7);
  assert.equal(held.trends.cohorts[0].acceptedLifetimeTokens.missing, 2);
  rows[1] = { ...rows[0], after: counts(55, 0, 0) };
  const other = evaluate();
  assert.equal(other.usage.observed.total, 37);
  assert.equal(other.usage.total, null);
  assert.equal(other.trends.cohorts[0].acceptedLifetimeTokens.measured, 2);
});

test('recorded outcomes appear on their own day without recharging earlier attempts', () => {
  const job = operational('outcome-only');
  job.measurement.acceptedAt = 400;
  job.measurement.outcomeHistory = [
    { at: 300, outcome: 'stopped' }, { at: 200, outcome: 'failed' }, { at: 205, outcome: 'stopped' },
  ];
  const day = (start, end) => observeTeam(input([job], { start, end }));
  assert.equal(day(100, 200).works[0].outcome, 'unknown');
  assert.equal(day(150, 200).works.length, 0);
  assert.equal(day(200, 205).works[0].outcome, 'failed');
  const only = day(200, 300);
  assert.equal(only.works.length, 1);
  assert.equal(only.works[0].outcome, 'stopped');
  assert.deepEqual(only.works[0].trials, []);
  assert.equal(only.works[0].elapsedInPeriodMs, null);
  assert.equal(only.groups.product.byOutcome.stopped.works, 1);
  assert.deepEqual(only.trends.cohorts[0].outcomes, { stopped: 1 });
  assert.equal(only.usage.total.total, 0);
  assert.deepEqual(only.usage.observationKeys, []);
  assert.equal(day(300, 350).works[0].outcome, 'stopped');
  assert.deepEqual(day(350, 400).trends.cohorts, []);
  assert.equal(day(400, 410).works[0].acceptedLifetimeUsage.total.total, 120);
  const weekly = day(100, 410);
  assert.equal(weekly.usage.total.total, 120);
  assert.deepEqual(weekly.trends.cohorts[0].outcomes, { accepted: 1 });
  const cliResult = spawnSync(process.execPath, [cli], {
    input: JSON.stringify(input([job], { start: 200, end: 300 })), encoding: 'utf8',
  });
  assert.equal(cliResult.status, 0);
  assert.deepEqual(JSON.parse(cliResult.stdout), only);
});
