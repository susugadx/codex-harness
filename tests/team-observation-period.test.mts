import test from 'node:test';
import assert from 'node:assert/strict';
import { runObservation } from './helpers/observation-cli.mts';
import { reserve, settle } from '../scripts/lib/work.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { present, observeComparison, parseReport, key, supportTarget, window,
  counts, makeRecord, addFailure, input, plan, comparisonInput, matched, operational } from './helpers/team-observation-fixture.mts';

function runningRecord() {
  const record = makeRecord();
  const [attempt] = record.work.attempts;
  attempt.state = 'running';
  delete attempt.ended;
  record.measurement.acceptedAt = null;
  return record;
}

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
  assert.equal(observeTeam(input([record])).usage.total?.total, 120);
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
  assert.equal(result.usage.total?.total, 140);
  assert.equal(result.works[0].acceptedLifetimeUsage?.total?.total, 120);
  const after = observeTeam(input([accepted], { start: 150, end: 190 }));
  assert.equal(after.works[0].elapsedInPeriodMs, 10);
  assert.equal(after.works[0].elapsedThroughAcceptanceMs, null);
  assert.equal(after.usage.total?.total, 20);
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
  assert.equal(burden.groups.product.byOutcome.failed.periodUsage.observed?.total, 120);
  assert.equal(burden.usage.observed?.total, 120);
  assert.equal(burden.usage.unattributed.observed?.total, 30);
  assert.equal(burden.usage.total, null);
});

test('the documented CLI input distinguishes an open snapshot from a complete later period', () => {
  const record = makeRecord();
  record.work.attempts[0].state = 'running';
  delete record.work.attempts[0].ended;
  record.measurement.acceptedAt = null;
  const trial = record.measurement.attempts[0];
  delete trial.activeMs;
  delete trial.waitingMs;
  present(trial.usage).completeThrough = 145;
  assert.equal(observeTeam(input([record])).usage.total, null);
  assert.equal(observeTeam(input([record], { start: 100, end: 145 })).usage.total?.total, 120);
});

test('an older event watermark does not become complete when the ledger closes the trial', () => {
  const record = makeRecord();
  const trial = record.measurement.attempts[0];
  present(trial.usage).completeThrough = 135;
  const old = observeTeam(input([record]));
  assert.equal(old.usage.total, null);
  assert.ok(old.usage.reasons.includes('incomplete_coverage'));
  present(trial.usage).completeThrough = 140;
  assert.equal(observeTeam(input([record])).usage.total?.total, 120);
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
  assert.equal(report.works[0].acceptedLifetimeUsage?.total, null);
});

test('an ongoing trial only contributes time observed in the measurement window', () => {
  const record = runningRecord();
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
  const compared = observeComparison(comparisonInput(records, plan));
  assert.equal(compared.comparison.matched, 1);
  assert.equal(compared.comparison.quality, 'unconfirmed');
});

test('later acceptance preserves the recorded work outcome for the earlier interval', () => {
  const failed = makeRecord('failed-work');
  failed.measurement.acceptedAt = null;
  failed.measurement.outcome = 'failed';
  const before = observeTeam(input([failed]));
  failed.measurement.acceptedAt = 225;
  const after = observeTeam(input([failed]));
  assert.deepEqual(after.groups.product.byOutcome, before.groups.product.byOutcome);
  assert.equal(after.groups.product.byOutcome.failed.periodUsage.total?.total, 120);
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
  assert.equal(report.usage.total?.total, 160);
  assert.equal(report.works[0].acceptedLifetimeUsage?.total?.total, 130);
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
  const record = runningRecord();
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
  const evaluate = () => observeComparison(comparisonInput(records, plan));
  assert.equal(evaluate().comparison.matched, 0);
  for (const record of records) record.measurement.attempts[1].model = 'gpt-6.2-sol';
  const correct = evaluate();
  assert.equal(correct.comparison.matched, 2);
  assert.equal(correct.comparison.overall?.reduction, 0.3);
});

test('closing a ledger run preserves the measured active and wait interval', () => {
  const record = runningRecord();
  const [attempt] = record.work.attempts;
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

test('a complete empty period has verified zero usage, unlike an unobserved period', () => {
  const record = makeRecord();
  const period = { start: 140, end: 150 };
  const complete = observeTeam(input([record], period));
  assert.equal(complete.works[0].accepted, true);
  assert.equal(complete.usage.total?.total, 0);
  assert.equal(complete.usage.observed?.input, 0);
  const incomplete = observeTeam({ ...input([record], period), inventoryComplete: false });
  assert.equal(incomplete.usage.total, null);
  assert.ok(incomplete.usage.reasons.includes('inventory-unconfirmed'));
  assert.equal(observeTeam(input([], period)).usage.total?.total, 0);
});

test('a complete trial inventory establishes zero time for roles without trials', () => {
  const record = makeRecord();
  const observed = (stage: ReturnType<typeof observeTeam>['stages'][string]) => [stage.elapsedInPeriodMs, stage.activeMs, stage.waitingMs];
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
  assert.equal(atCompletion.usage.total?.total, 0);
  assert.equal(work.acceptedLifetimeUsage?.total?.total, 120);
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

test('window inventory can establish zero while acceptance history is incomplete', () => {
  const record = makeRecord();
  record.measurement.inventoryComplete = false;
  const period = { start: 140, end: 150 };
  const evaluate = (complete: boolean) => observeTeam({ ...input([record], period), inventoryComplete: complete });
  const complete = evaluate(true);
  assert.equal(complete.usage.total?.total, 0);
  assert.equal(complete.works[0].usage.total?.total, 0);
  assert.equal(complete.groups.product.byDifficulty.bounded.periodUsage.total?.total, 0);
  assert.equal(complete.groups.product.byOutcome.accepted.periodUsage.total?.total, 0);
  assert.equal(complete.works[0].acceptedLifetimeUsage?.total, null);
  const incomplete = evaluate(false);
  assert.equal(incomplete.usage.total, null);
  assert.equal(incomplete.works[0].usage.total, null);
  assert.equal(incomplete.groups.product.byOutcome.accepted.periodUsage.total, null);
});

test('period workload and comparison coverage can be certified separately', () => {
  const records = matched();
  records[1].measurement.interventions = 1;
  const request = input(records);
  const baseline = observeComparison({ ...request, comparison: plan });
  assert.equal(baseline.comparison.overall?.reduction, 0.3);
  assert.ok(baseline.candidate);
  const incompleteComparison = observeComparison({ ...request, comparison: { ...plan, inventoryComplete: false } });
  assert.deepEqual(incompleteComparison.usage, baseline.usage);
  assert.equal(incompleteComparison.comparison.overall?.reduction, null);
  assert.deepEqual(incompleteComparison.comparison.adverseEvidence, baseline.comparison.adverseEvidence);
  assert.equal(incompleteComparison.candidate, null);
  const incompletePeriod = observeComparison({ ...request, inventoryComplete: false,
    comparison: { ...plan, inventoryComplete: true } });
  assert.equal(incompletePeriod.usage.total, null);
  assert.equal(incompletePeriod.comparison.overall?.reduction, 0.3);
  assert.equal(present(incompletePeriod.candidate).key, present(baseline.candidate).key);
  assert.throws(() => observeTeam({ ...request, comparison: { ...plan, inventoryComplete: 'true' } }),
    /invalid comparison plan/);
});

test('stage time preserves measured phase subtotals and trial coverage independently', () => {
  const record = makeRecord();
  for (const [id, measurements] of [['active-only', { activeMs: 8 }], ['waiting-only', { waitingMs: 5 }]] as const) {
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
  const evaluate = (complete: boolean) => observeTeam({ ...input([record]), inventoryComplete: complete });
  const check = (phase: ReturnType<typeof observeTeam>['stages'][string], allowed: boolean) => {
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
  assert.equal(day2.works[0].acceptedLifetimeUsage?.total?.total, 120);
  assert.deepEqual(day2.works[0].acceptedLifetimeUsage?.observationKeys, firstDayKeys);
});

test('target-unconfirmed usage keeps its own provenance in the acceptance period', () => {
  const record = makeRecord();
  addFailure(record);
  delete record.measurement.attempts[1].targetId;
  const day1 = observeTeam(input([record], { start: 100, end: 140 }));
  const day2 = observeTeam(input([record], { start: 140, end: 150 }));
  const first = day1.usage.unattributed;
  const received = present(day2.works[0].acceptedLifetimeUsage);
  assert.equal(first.observed?.total, 30);
  assert.equal(first.observationKeys.length, 1);
  assert.deepEqual(first.observationKeys, day1.works[0].trials.find(trial => trial.role === 'worker')?.usage.observationKeys);
  assert.deepEqual(day2.works[0].trials, []);
  assert.equal(received.total, null);
  assert.equal(received.unattributed.observed?.total, 30);
  assert.deepEqual(received.unattributed.observationKeys, first.observationKeys);
  assert.ok(received.observationKeys.every(key => !first.observationKeys.includes(key)));
  assert.deepEqual(received.byModel['gpt-6.2-sol'].observationKeys, received.observationKeys);
});

test('recorded outcomes appear on their own day without recharging earlier attempts', () => {
  const job = operational('outcome-only');
  job.measurement.acceptedAt = 400;
  job.measurement.outcomeHistory = [
    { at: 300, outcome: 'stopped' }, { at: 200, outcome: 'failed' }, { at: 205, outcome: 'stopped' },
  ];
  const day = (start: number, end: number) => observeTeam(input([job], { start, end }));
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
  assert.equal(only.usage.total?.total, 0);
  assert.deepEqual(only.usage.observationKeys, []);
  assert.equal(day(300, 350).works[0].outcome, 'stopped');
  assert.deepEqual(day(350, 400).trends.cohorts, []);
  assert.equal(day(400, 410).works[0].acceptedLifetimeUsage?.total?.total, 120);
  const weekly = day(100, 410);
  assert.equal(weekly.usage.total?.total, 120);
  assert.deepEqual(weekly.trends.cohorts[0].outcomes, { accepted: 1 });
  const cliResult = runObservation(input([job], { start: 200, end: 300 }));
  assert.equal(cliResult.status, 0);
  assert.deepEqual(parseReport(cliResult.stdout), only);
});
