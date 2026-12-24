import test from 'node:test';
import assert from 'node:assert/strict';
import { reserve, settle } from '../scripts/lib/work.mjs';
import { present, observeComparison, eventRows, key, supportTarget, window,
  counts, makeRecord, addFailure, input, plan, comparisonInput, matched } from './helpers/team-observation-fixture.mts';

function matchedWithFailedWorker() {
  const records = matched();
  for (const record of records) {
    addFailure(record);
    Object.assign(record.measurement.attempts[1], { verified: true, modelEvidence: key('worker-proof'),
      model: 'gpt-6.2-astra', speed: 'standard', effort: 'high' });
  }
  return records;
}

test('matched comparison separates raw token arithmetic, quality, and one candidate', () => {
  const records = matched();
  const result = observeComparison(comparisonInput(records, plan));
  assert.equal(result.comparison.matched, 2);
  assert.equal(result.comparison.overall?.reduction, 0.3);
  assert.equal(result.comparison.quality, 'maintained');
  assert.equal(result.candidate, null);
  records[1].measurement.interventions = 1;
  const worse = observeComparison(comparisonInput(records, plan));
  assert.equal(worse.comparison.quality, 'worsened');
  assert.equal(present(worse.candidate).evidence.length, 3);
  assert.deepEqual(observeComparison(comparisonInput(records.toReversed(), plan)), worse);
});

test('zero baseline, short follow-up, differing speed and small samples stay distinguishable', () => {
  const records = matched();
  records[0].measurement.quality.followupMs = null;
  for (const index of [0, 2]) eventRows(records[index].measurement.attempts[0])[0].counts = counts(0, 0, 0);
  const result = observeComparison(comparisonInput(records, plan));
  assert.equal(result.comparison.overall?.reason, 'zero-baseline');
  assert.equal(result.comparison.overall?.reduction, null);
  assert.equal(result.comparison.quality, 'unconfirmed');
  assert.equal(observeComparison(comparisonInput(records.slice(0, 2), plan)).comparison.overall?.reason,
    'insufficient-matched-coverage');
  records[3].measurement.attempts[0].speed = 'fast';
  assert.equal(observeComparison(comparisonInput(records, plan)).comparison.unmatched, 2);
});

test('mixed-model trials keep model breakdowns and never emit a pooled reduction', () => {
  const records = matchedWithFailedWorker();
  const result = observeComparison(comparisonInput(records, plan));
  assert.equal(result.comparison.overall, null);
  assert.equal(result.comparison.overallReason, 'no-common-aggregate-unit');
  assert.equal(result.comparison.byModel['gpt-6.2-astra'].reduction, 0);
  assert.equal(result.comparison.byModel['gpt-6.2-sol'].reduction, 0.3);
});

test('unbound target, missing Astra, and different job classes cannot satisfy pair requirements', () => {
  const records = matched();
  records[0].measurement.acceptedTarget = key('other-target');
  const differentTarget = observeComparison(comparisonInput(records, plan));
  assert.equal(differentTarget.comparison.matched, 1);
  const unbound = differentTarget.works.find(work => work.acceptedLifetimeUsage?.total === null);
  assert.ok(unbound?.acceptedLifetimeUsage?.reasons.includes('acceptance-target-unconfirmed'));
  const difficult = matched();
  for (const record of difficult) record.measurement.difficulty = 'unknown-cause';
  assert.equal(observeComparison(comparisonInput(difficult, plan)).comparison.matched, 0);
  const differentCategory = matched();
  for (const record of differentCategory.slice(2)) record.measurement.category = 'harness';
  const grouped = observeComparison(comparisonInput(differentCategory, plan)).comparison;
  assert.equal(grouped.quality, 'unconfirmed');
  assert.equal(grouped.overall, null);
  assert.deepEqual(grouped.cohorts.map(cohort => cohort.matched), [1, 1]);
  assert.ok(grouped.cohorts.every(cohort => cohort.overall?.reduction === null));
});

test('Astra versions and isolation are checked independently of token arithmetic', () => {
  const compare = { ...plan, base: 'B', candidate: 'B63' } as const;
  const records = matched();
  for (const record of records) {
    record.measurement.arm = record.measurement.arm === 'A' ? 'B' : 'B63';
    record.measurement.attempts[0].effort = 'high';
    addFailure(record);
    Object.assign(record.measurement.attempts[1], { verified: true, modelEvidence: key('astra-proof'),
      model: record.measurement.arm === 'B' ? 'gpt-6.2-astra' : 'gpt-6.3-astra', speed: 'standard', effort: 'high' });
  }
  const replaced = observeComparison({ ...input(records), comparison: compare }).comparison;
  assert.equal(replaced.matched, 2);
  assert.equal(replaced.overall, null);
  assert.equal(replaced.byModel['gpt-6.3-astra'].reduction, null);

  const isolated = matched();
  for (const record of isolated.filter(record => record.measurement.arm === 'B')) {
    record.measurement.arm = 'C';
    Object.assign(record.measurement.attempts[0], { model: 'gpt-6.3-astra', effort: 'medium' });
  }
  const evaluateC = () => observeComparison({ ...input(isolated), comparison: { ...plan, candidate: 'C' } }).comparison;
  assert.equal(evaluateC().matched, 0);
  for (const record of isolated) record.measurement.isolated = true;
  assert.equal(evaluateC().matched, 2);
  assert.equal(evaluateC().overall, null);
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
  assert.equal(observeComparison(comparisonInput(records, plan)).comparison.matched, 0);
  for (const record of records) record.measurement.attempts[1].model = 'gpt-6.2-sol';
  assert.equal(observeComparison(comparisonInput(records, plan)).comparison.matched, 2);
});

test('an unaccepted comparison work retains coverage and gate failure before any rate is adopted', () => {
  const records = matched();
  const failed = makeRecord('failed-candidate', 80, 20, 'B');
  failed.measurement.acceptedAt = null;
  failed.measurement.outcome = 'failed';
  failed.measurement.quality.requiredChecks = 'failed';
  const report = observeComparison(comparisonInput([...records, failed], plan));
  assert.equal(report.comparison.matched, 2);
  assert.equal(report.comparison.unmatched, 1);
  assert.equal(report.comparison.overall?.reduction, null);
  assert.equal(report.comparison.quality, 'gate-failed');
  assert.equal(report.groups.product.byOutcome.failed.periodUsage.total?.total, 100);
  assert.equal(report.candidate, null);
});

test('an unclassifiable candidate still reports its explicit gate failure', () => {
  const records = matched();
  const failed = makeRecord('unclassified-candidate', 80, 20, 'B');
  failed.measurement.acceptedAt = null;
  delete failed.measurement.difficulty;
  failed.measurement.quality.requiredChecks = 'failed';
  const report = observeComparison(comparisonInput([...records, failed], plan));
  assert.equal(report.comparison.unmatched, 1);
  assert.equal(report.comparison.quality, 'gate-failed');
  assert.equal(report.candidate, null);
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
  eventRows(work.measurement.attempts[0])[0].at = 80;
  reserve(work.work, { id: 'continued', role: 'explorer', agent: 'phase-two' }, 125);
  settle(work.work, 'continued', 'completed', 135);
  work.measurement.attempts.push({
    id: 'continued', targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
      rows: [{ id: key('continued-usage'), at: 130, counts: counts(20, 0, 10) }] },
  });
  work.measurement.acceptedAt = 90;
  work.measurement.acceptedTarget = key('unbound');
  const evaluate = () => observeComparison(comparisonInput([...records, work], plan));
  const unconfirmed = evaluate();
  assert.equal(unconfirmed.comparison.unmatched, 1);
  assert.equal(unconfirmed.comparison.overall?.reduction, null);
  assert.equal(unconfirmed.groups.product.byOutcome['acceptance-unconfirmed'].periodUsage.total?.total, 30);
  work.measurement.acceptedTarget = supportTarget;
  const confirmed = evaluate();
  assert.equal(confirmed.comparison.unmatched, 0);
  assert.equal(confirmed.comparison.overall?.reduction, 0.3);
  assert.equal(confirmed.usage.total?.total, unconfirmed.usage.total?.total);
});

test('prior inactivity does not remove a failed nominated work from a comparison', () => {
  const records = matched();
  const failed = makeRecord('prior-failure', 80, 20, 'B');
  failed.work.start = 50;
  Object.assign(failed.work.attempts[0], { started: 55, ended: 90 });
  eventRows(failed.measurement.attempts[0])[0].at = 70;
  failed.measurement.acceptedAt = null;
  failed.measurement.outcome = 'failed';
  failed.measurement.quality.requiredChecks = 'failed';
  const result = observeComparison(comparisonInput([...records, failed], plan));
  assert.equal(result.works.length, 4);
  assert.equal(result.comparison.unmatched, 1);
  assert.equal(result.comparison.quality, 'gate-failed');
  assert.equal(result.comparison.overall?.reduction, null);
});

test('an incomplete work inventory cannot confirm a comparison or emit a candidate', () => {
  const records = matched();
  records[1].measurement.inventoryComplete = false;
  records[1].measurement.interventions = 8;
  const report = observeComparison(comparisonInput(records, plan));
  assert.equal(report.comparison.matched, 1);
  assert.equal(report.comparison.unmatched, 2);
  assert.equal(report.comparison.quality, 'unconfirmed');
  assert.equal(report.candidate, null);
});

test('a partial comparison registration remains in coverage without an assigned arm', () => {
  const records = matched();
  const other = makeRecord('unassigned-failure');
  other.measurement.acceptedAt = null;
  other.measurement.outcome = 'failed';
  other.measurement.match = key('known-comparison-link');
  other.measurement.quality.requiredChecks = 'failed';
  delete other.measurement.arm;
  const evaluate = () => observeComparison(comparisonInput([...records, other], plan));
  const incomplete = evaluate();
  assert.equal(incomplete.comparison.unassigned, 1);
  assert.equal(incomplete.comparison.unmatched, 1);
  assert.equal(incomplete.comparison.overall?.reduction, null);
  assert.equal(incomplete.comparison.quality, 'gate-failed');
  assert.equal(incomplete.candidate, null);
  delete other.measurement.match;
  const unrelated = evaluate();
  assert.equal(unrelated.comparison.unmatched, 0);
  assert.equal(unrelated.comparison.overall?.reduction, 0.3);
  assert.equal(unrelated.usage.total?.total, incomplete.usage.total?.total);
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
  const evaluate = () => observeComparison(comparisonInput(records, plan)).comparison;
  const reused = evaluate();
  assert.equal(reused.matched, 0);
  assert.equal(reused.unmatched, 4);
  records[2].measurement.category = records[3].measurement.category = 'harness';
  assert.equal(evaluate().matched, 0);
  records[2].measurement.category = records[3].measurement.category = 'product';
  records[2].measurement.match = records[3].measurement.match = key('unique-second-match');
  assert.equal(evaluate().matched, 2);
  assert.equal(evaluate().overall?.reduction, 0.3);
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
    ] as const) {
      reserve(record.work, { id, role: 'worker', task: id, agent: 'worker' }, started);
      settle(record.work, id, 'completed', ended);
      record.measurement.attempts.push({
        id, targetId: supportTarget, verified: true, model, modelEvidence: key('work-proof'),
        effort: 'high', speed: 'standard', usage: { source: 'approved-record', scope: 'exclusive', mode: 'events',
          complete: true, rows: [{ id: key(record.work.workId + '-' + id), at: started, counts: counts(8, 0, 2) }] },
      });
    }
  }
  const result = observeComparison({ ...input(records), comparison: { ...plan, candidate: 'C' } }).comparison;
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
  const evaluate = () => observeComparison(comparisonInput([...records, outsideArm], plan)).comparison;
  assert.equal(evaluate().matched, 1);
  assert.equal(evaluate().reusedMatchCount, 1);
  assert.equal(evaluate().overall?.reduction, null);
  outsideArm.work.start = 50;
  Object.assign(outsideArm.work.attempts[0], { started: 55, ended: 90 });
  eventRows(outsideArm.measurement.attempts[0])[0].at = 70;
  outsideArm.measurement.acceptedAt = 95;
  assert.equal(evaluate().matched, 1);
  outsideArm.measurement.match = key('corrected-independent-match');
  assert.equal(evaluate().matched, 2);
  assert.equal(evaluate().overall?.reduction, 0.3);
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
  const result = observeComparison(comparisonInput(records, plan)).comparison;
  assert.equal(result.matched, 0);
  assert.equal(result.quality, 'unconfirmed');
  assert.equal(result.overall?.base.median, 100);
  assert.equal(result.overall?.candidate.median, 70);
  assert.equal(result.overall?.reduction, null);
  assert.equal(result.overallReason, 'different-metered-settings');
});

test('matched model observations retain measured statistics while other usage is missing', () => {
  const records = matchedWithFailedWorker();
  present(records[1].measurement.attempts[0].usage).complete = false;
  const result = observeComparison(comparisonInput(records, plan));
  const astra = result.comparison.byModel['gpt-6.2-astra'];
  assert.deepEqual(astra.base, { measured: 2, missing: 0, min: 30, median: 30, max: 30 });
  assert.deepEqual(astra.candidate, astra.base);
  assert.equal(astra.reason, 'missing-comparable-usage');
  assert.equal(astra.reduction, null);
  assert.equal(result.comparison.byModel['gpt-6.2-sol'].candidate.measured, 1);
});

test('Astra replacement requires an Astra trial before acceptance', () => {
  const records = matched();
  for (const record of records) {
    const { measurement, work } = record;
    measurement.arm = measurement.arm === 'A' ? 'B' : 'B63';
    measurement.attempts[0].effort = 'high';
    reserve(work, { id: 'astra', role: 'worker', agent: 'astra-worker' }, present(measurement.acceptedAt));
    settle(work, 'astra', 'completed', present(measurement.acceptedAt));
    measurement.attempts.push({
      id: 'astra', targetId: supportTarget, verified: true, modelEvidence: key('astra-proof'),
      model: measurement.arm === 'B' ? 'gpt-6.2-astra' : 'gpt-6.3-astra', speed: 'standard', effort: 'high',
      usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
    });
  }
  const evaluate = () => observeComparison({ ...input(records),
    comparison: { ...plan, base: 'B', candidate: 'B63' } }).comparison;
  const evidenceOnly = evaluate();
  assert.equal(evidenceOnly.matched, 0);
  assert.equal(evidenceOnly.overall?.base.median, 100);
  assert.equal(evidenceOnly.overall?.reduction, null);
  assert.equal(evidenceOnly.overallReason, 'insufficient-matched-coverage');
  for (const record of records) {
    record.work.attempts[1].started -= 5;
    present(record.measurement.attempts[1].usage).rows = [
      { id: key(record.work.workId + '-astra'), at: 143, counts: counts(5, 0, 5) },
    ];
  }
  const realWork = evaluate();
  assert.equal(realWork.matched, 2);
  assert.equal(realWork.overallReason, 'no-common-aggregate-unit');
});

test('an evidence-only delegate cannot compensate for a different model in actual work', () => {
  const records = matched();
  const workModel = 'gpt-6-luna';
  const evidenceModel = 'gpt-6.1-terra';
  for (const { work, measurement } of records) {
    for (const [id, model, start, end, rows] of [
      ['work', workModel, 112, 130, [{ id: key(work.workId + '-delegate'), at: 120, counts: counts(7, 0, 3) }]],
      ['evidence', evidenceModel, present(measurement.acceptedAt), present(measurement.acceptedAt), []],
    ] as const) {
      reserve(work, { id, role: 'worker', task: id, agent: 'delegate' }, start);
      settle(work, id, 'completed', end);
      measurement.attempts.push({
        id, targetId: supportTarget, verified: true, modelEvidence: key(work.workId + id + '-proof'),
        model, speed: 'standard', effort: 'high',
        usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows: [...rows] },
      });
    }
  }
  records[1].measurement.interventions = 1;
  const evaluate = () => observeComparison(comparisonInput(records, plan));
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

test('zero-use trials cannot compensate for speed changes on token-consuming trials', () => {
  const records = matched();
  for (const { work, measurement } of records) {
    reserve(work, { id: 'secondary-parent', role: 'parent', task: 'secondary-parent', agent: 'team-lead' }, 110);
    settle(work, 'secondary-parent', 'completed', 140);
    measurement.attempts.push({
      ...measurement.attempts[0], id: 'secondary-parent', speed: 'fast',
      activeMs: null, waitingMs: null, usage: { ...present(measurement.attempts[0].usage), rows: [] },
    });
  }
  const evaluateReport = () => observeComparison(comparisonInput(records, plan));
  const evaluate = () => evaluateReport().comparison;
  assert.equal(evaluate().overall?.reduction, 0.3);
  for (const { measurement } of records.filter(record => record.measurement.arm === 'B')) {
    measurement.attempts[0].speed = 'fast';
    measurement.attempts[1].speed = 'standard';
  }
  const changedSpeed = evaluate();
  assert.equal(changedSpeed.matched, 0);
  assert.equal(changedSpeed.unmatched, 4);
  assert.equal(changedSpeed.settingsMismatch, 2);
  assert.equal(changedSpeed.overall?.base.median, 100);
  assert.equal(changedSpeed.overall?.candidate.median, 70);
  assert.equal(changedSpeed.overall?.reduction, null);
  assert.equal(changedSpeed.overall?.reason, 'different-metered-settings');
  records[1].measurement.interventions = 1;
  for (const { measurement } of records.filter(record => record.measurement.arm === 'A')) {
    present(measurement.attempts[0].usage).complete = false;
  }
  const incomplete = evaluateReport();
  assert.equal(incomplete.comparison.settingsMismatch, 2);
  assert.equal(incomplete.comparison.overall?.reason, 'different-metered-settings');
  assert.equal(incomplete.candidate, null);
  assert.equal(incomplete.comparison.adverseEvidence.length, 2);
  for (const { measurement } of records.slice(0, 2)) {
    const attempt = measurement.attempts[0];
    const saved = present(attempt.usage);
    attempt.usage = { ...saved, rows: [], complete: false };
    const oneSided = evaluateReport();
    assert.equal(oneSided.comparison.settingsMismatch, 2);
    assert.equal(oneSided.comparison.overall?.reason, 'different-metered-settings');
    assert.equal(oneSided.candidate, null);
    assert.deepEqual(oneSided.comparison.adverseEvidence, incomplete.comparison.adverseEvidence);
    attempt.usage = saved;
  }
  for (const { measurement } of records) present(measurement.attempts[1].usage).complete = false;
  const possibleOverlap = evaluateReport();
  assert.equal(possibleOverlap.comparison.settingsMismatch, 0);
  assert.equal(possibleOverlap.comparison.overall?.reason, 'missing-comparable-usage');
  assert.ok(possibleOverlap.candidate);
  for (const { measurement } of records) {
    present(measurement.attempts[0].usage).complete = true;
    present(measurement.attempts[1].usage).complete = true;
    if (measurement.arm === 'B') present(measurement.attempts[0].usage).rows = [];
  }
  assert.equal(evaluate().overall?.reduction, 1);
});

test('the Astra version comparison cannot hide another change in actual settings', () => {
  const records = matched();
  for (const { work, measurement } of records) {
    measurement.arm = measurement.arm === 'A' ? 'B' : 'B63';
    measurement.attempts[0].effort = 'high';
    const model = measurement.arm === 'B' ? 'gpt-6.2-astra' : 'gpt-6.3-astra';
    for (const speed of ['standard', 'fast'] as const) {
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
  const evaluate = () => observeComparison({ ...input(records),
    comparison: { ...plan, base: 'B', candidate: 'B63' } });
  const aligned = evaluate();
  assert.equal(aligned.comparison.matched, 2);
  assert.equal(aligned.comparison.byModel['gpt-6.2-sol'].reduction, 0.3);
  assert.ok(aligned.candidate);
  for (const { measurement } of records.filter(record => record.measurement.arm === 'B63')) {
    [present(measurement.attempts[1].usage).rows, present(measurement.attempts[2].usage).rows] =
      [present(measurement.attempts[2].usage).rows, present(measurement.attempts[1].usage).rows];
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
  const evaluate = () => observeComparison(comparisonInput(records, plan));
  const aligned = evaluate();
  assert.ok(aligned.candidate);
  records[1].measurement.attempts[0].speed = 'fast';
  const changed = evaluate();
  assert.equal(changed.comparison.matched, 1);
  assert.equal(changed.comparison.settingsMismatch, 1);
  assert.equal(changed.comparison.unmatched, 2);
  assert.equal(changed.comparison.overall?.candidate.measured, 2);
  assert.equal(changed.comparison.overall?.candidate.median, 70);
  assert.equal(changed.comparison.overall?.reduction, null);
  assert.equal(changed.comparison.overallReason, 'different-metered-settings');
  assert.equal(changed.comparison.quality, 'unconfirmed');
  assert.deepEqual(changed.comparison.adverseEvidence, aligned.comparison.adverseEvidence);
  assert.equal(changed.candidate, null);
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
  const result = observeComparison(comparisonInput(records, plan));
  assert.equal(result.comparison.matched, 2);
  assert.equal(result.comparison.unmatched, 0);
  assert.equal(result.comparison.overall?.reduction, 0.3);
  assert.ok(result.candidate);
  const astraComparison = { ...plan, base: 'B', candidate: 'B63' } as const;
  const astra = observeComparison({ ...input(records), comparison: astraComparison });
  assert.equal(astra.comparison.matched, 2);
  assert.equal(astra.comparison.unmatched, 0);
  assert.equal(astra.comparison.byModel['gpt-6.2-sol'].reduction, 0.3);
  other[1].measurement.arm = null;
  const incomplete = observeComparison(comparisonInput(records, plan));
  assert.equal(incomplete.comparison.overall?.reduction, null);
  assert.equal(incomplete.comparison.unassigned, 1);
});
