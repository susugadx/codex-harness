import test from 'node:test';
import assert from 'node:assert/strict';
import { runObservation } from './helpers/observation-cli.mjs';
import { reserve, settle } from '../scripts/lib/work.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { present, observeComparison, counterRows, eventRows, field, arrayField,
  parseReport, type Sample, type Counter, key, supportTarget, counts, makeRecord, addFailure, input, plan, comparisonInput, matched, operational } from './helpers/team-observation-fixture.mts';

test('canonical work and event identities make repeated intake idempotent; failure adds to work burden', () => {
  const record = makeRecord();
  assert.equal(observeTeam(input([record])).usage.total?.total, 120);
  const rows = eventRows(record.measurement.attempts[0]);
  rows.push(rows[0]);
  const before = observeTeam(input([record]));
  assert.deepEqual(observeTeam(input([record, record])), before);
  assert.equal(before.usage.total?.cachedInput, 80);
  assert.equal(before.usage.total?.reasoning, null);
  addFailure(record);
  const report = observeTeam(input([record, record]));
  assert.equal(report.usage.total?.total, 150);
  assert.equal(report.groups.product.accepted, 1);
  assert.equal(report.groups.product.byDifficulty.bounded.acceptedLifetimeTokens.median, 150);
  assert.equal(report.works[0].elapsedThroughAcceptanceMs, 45);
  assert.equal(report.works[0].stages.parent.elapsedInPeriodMs, 35);
  assert.equal(report.works[0].stages.parent.activeMs, 20);
  assert.equal(report.works[0].stages.parent.waitingMs, 15);
  assert.equal(report.works[0].stages.worker.elapsedInPeriodMs, 25);
  assert.equal(report.works[0].stages.worker.failed, 1);
  assert.equal(report.usage.byModel.unknown.total?.total, 30);
  assert.equal(report.works[0].trials[1].parent, report.works[0].trials[0].key);
});

test('partial and inclusive observations, old records and failure-only periods retain missing evidence', () => {
  const record = makeRecord();
  addFailure(record);
  present(record.measurement.attempts[0].usage).scope = 'inclusive';
  record.measurement.acceptedAt = null;
  const partial = observeTeam(input([record]));
  assert.equal(partial.usage.total, null);
  assert.equal(partial.usage.observed?.total, 30);
  assert.ok(partial.usage.reasons.includes('non_exclusive'));
  assert.equal(partial.groups.product.accepted, 0);
  assert.equal(partial.groups.product.byDifficulty.bounded.acceptedLifetimeTokens.median, null);
  const legacy = observeTeam(input([{ project: record.project, work: record.work }]));
  assert.equal(legacy.groups.unknown.byOutcome.unknown.works, 1);
  assert.equal(legacy.usage.total, null);
  assert.equal(legacy.usage.observed, null);
  assert.equal(legacy.stages.worker.failed, 1);
  present(record.measurement.attempts[0].usage).scope = 'exclusive';
  const failureOnly = observeTeam(input([record], { start: 110, end: 130 }));
  assert.equal(failureOnly.usage.total?.total, 30);
  assert.equal(failureOnly.groups.product.byDifficulty.bounded.acceptedLifetimeTokens.median, null);
});

test('retaining incomplete inventories and globally reused sources prevents double counting', () => {
  const first = makeRecord();
  const second = makeRecord('job-two');
  present(second.measurement.attempts[0].usage).rows = present(first.measurement.attempts[0].usage).rows;
  const duplicateSource = observeTeam(input([first, second]));
  assert.equal(duplicateSource.usage.total, null);
  assert.equal(duplicateSource.usage.observed, null);
  assert.ok(duplicateSource.usage.reasons.includes('conflicting_id'));
  const coverage = observeTeam({ ...input([first]), inventoryComplete: false });
  assert.equal(coverage.usage.total, null);
  assert.equal(coverage.usage.byModel['gpt-6.2-sol'].total, null);
  assert.equal(coverage.usage.observed?.total, 120);
});

test('scope keys distinguish corrections from separate ranges, with repeatable source keys', () => {
  const record = makeRecord();
  const full = observeTeam(input([record]));
  const subset = observeTeam({ ...input([record]), scopeId: key('selected-projects') });
  assert.notEqual(full.key, subset.key);
  assert.deepEqual(full.works[0].trials[0].usage.observationKeys, subset.works[0].trials[0].usage.observationKeys);
  assert.equal(full.works[0].trials[0].usage.observationKeys.length, 1);
  assert.notEqual(full.works[0].trials[0].usage.observationKeys[0], present(record.measurement.attempts[0].usage).rows[0].id);
  const changed = eventRows(record.measurement.attempts[0])[0].counts;
  changed.input = present(changed.input) + 1;
  assert.equal(observeTeam(input([record])).key, full.key);
});

test('a later acceptance cannot remove a historically unaccepted comparison work', () => {
  const records = matched();
  const later = makeRecord('later-candidate', 65, 15, 'B');
  later.measurement.acceptedAt = null;
  later.measurement.outcome = 'unaccepted';
  const evaluate = () => observeComparison(comparisonInput([...records, later], plan));
  const pending = evaluate();
  assert.equal(pending.comparison.unmatched, 1);
  assert.equal(pending.comparison.overall?.reduction, null);
  later.measurement.acceptedAt = 225;
  const subsequent = evaluate();
  assert.deepEqual(subsequent.comparison, pending.comparison);
  assert.equal(subsequent.groups.product.byOutcome.unaccepted.works, 1);
  assert.equal(subsequent.groups.product.accepted, 4);
  assert.equal(subsequent.usage.total?.total, 420);
});

test('a damaged copy of an identifiable original also quarantines its valid owner', () => {
  const original = makeRecord();
  const delayed = makeRecord('delayed');
  delayed.work.start = 200;
  Object.assign(delayed.work.attempts[0], { started: 205, ended: 240 });
  delayed.measurement.acceptedAt = 245;
  const row = eventRows(delayed.measurement.attempts[0])[0];
  row.id = present(original.measurement.attempts[0].usage).rows[0].id;
  row.at = 230;
  row.counts.cachedInput = 101;
  const report = observeTeam(input([original, delayed]));
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observed, null);
  assert.ok(report.usage.reasons.includes('conflicting_id'));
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
  assert.equal(evaluated.usage.observed?.total, 8);
  assert.equal(evaluated.usage.total, null);
  const child = present(evaluated.works[0].trials.find(trial => trial.role === 'worker'));
  assert.equal(child.usage.total?.total, 8);
  assert.equal(child.usage.observationKeys.length, 1);
});

test('conflicting origins do not hide other verified events or their observation keys', () => {
  const original = makeRecord();
  const rerun = makeRecord('rerun-source');
  const made = present(original.measurement.attempts[0].usage).rows;
  made.push({ id: key('shared-but-ambiguous'), at: 132, counts: counts(8, 0, 2) });
  present(rerun.measurement.attempts[0].usage).rows = [structuredClone(made[1])];
  const report = observeTeam(input([original, rerun]));
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observed?.total, 120);
  assert.equal(report.works.flatMap(work => work.trials.flatMap(trial => trial.usage.observationKeys)).length, 1);
});

test('an invalid coverage timestamp on a repeated origin leaves other observed rows intact', () => {
  const original = makeRecord();
  const duplicate = makeRecord('duplicate-at-horizon');
  const [first] = original.measurement.attempts;
  const shared = { id: key('ambiguous-at-horizon'), at: 132, counts: counts(8, 0, 2) };
  eventRows(first).push(shared);
  present(first.usage).completeThrough = 132;
  present(duplicate.measurement.attempts[0].usage).rows = [structuredClone(shared)];
  const result = observeTeam(input([original, duplicate]));
  assert.equal(result.usage.total, null);
  assert.equal(result.usage.observed?.total, 120);
  assert.ok(result.usage.reasons.includes('outside_coverage'));
  assert.equal(result.works.flatMap(work => work.trials.flatMap(trial => trial.usage.observationKeys)).length, 1);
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
  assert.equal(result.usage.observed?.total, 8);
  assert.ok(result.usage.reasons.includes('overlap'));
  assert.equal(result.works[0].trials[0].usage.observationKeys.length, 1);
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
  present(record.measurement.attempts[0].usage).rows[0].sameGeneration = true;
  assert.ok(!evaluate().reasons.includes('reset'));
  assert.ok(evaluate().reasons.includes('invalid_delta'));
  present(record.measurement.attempts[0].usage).rows[0].sameGeneration = false;
  present(record.measurement.attempts[0].usage).rows[0].after = counts(1, 0, 0);
  assert.ok(evaluate().reasons.includes('reset'));
  assert.ok(!evaluate().reasons.includes('invalid_delta'));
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
  const evaluate = () => observeComparison(comparisonInput(records, plan));
  const mismatched = evaluate();
  assert.equal(mismatched.comparison.settingsMismatch, 2);
  assert.equal(mismatched.comparison.overallReason, 'different-metered-settings');
  assert.equal(mismatched.candidate, null);
  assert.equal(mismatched.comparison.adverseEvidence.length, 2);
  for (const measured of [counts(null, null, 7), counts(null, 7, 0), { ...counts(0, null, null), reasoning: 7 }]) {
    for (const { measurement } of records.filter(record => record.measurement.arm === 'A')) {
      eventRows(measurement.attempts[1])[0].counts = measured;
    }
    const report = evaluate();
    assert.equal(report.comparison.settingsMismatch, 2);
    assert.equal(report.candidate, null);
    assert.equal(report.usage.total, null);
  }
  for (const { measurement } of records.filter(record => record.measurement.arm === 'B')) {
    present(measurement.attempts[1].usage).complete = false;
  }
  const unknown = evaluate();
  assert.equal(unknown.comparison.settingsMismatch, 0);
  assert.equal(unknown.comparison.byModel['gpt-6.2-sol'].reason, 'missing-comparable-usage');
  assert.ok(unknown.candidate);
});

test('incomplete trial evidence cannot remove observations from a confirmed acceptance pair', () => {
  const records = matched();
  for (const { work, measurement } of records) {
    reserve(work, { id: 'support', role: 'worker', agent: 'support' }, present(measurement.acceptedAt));
    settle(work, 'support', 'completed', present(measurement.acceptedAt));
    measurement.attempts.push({
      id: 'support', targetId: supportTarget, verified: true, modelEvidence: key(work.workId + '-support'),
      model: 'gpt-6.1-terra', effort: 'high', speed: 'standard',
      usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows: [] },
    });
  }
  records[1].measurement.interventions = 1;
  const evaluate = (all = records) => observeComparison(comparisonInput(all, plan));
  const aligned = evaluate();
  assert.ok(aligned.candidate);
  const affected = records[1].measurement;
  delete affected.attempts[1].targetId;
  const missingTarget = evaluate();
  assert.equal(missingTarget.comparison.matched, 1);
  assert.equal(missingTarget.comparison.overall?.candidate.measured, 2);
  assert.equal(missingTarget.comparison.overall?.candidate.median, 70);
  assert.equal(missingTarget.comparison.overall?.reduction, null);
  assert.deepEqual(missingTarget.comparison.adverseEvidence, aligned.comparison.adverseEvidence);
  assert.equal(missingTarget.candidate, null);
  affected.attempts[1].targetId = supportTarget;
  affected.inventoryComplete = false;
  const missingInventory = evaluate();
  assert.equal(missingInventory.comparison.matched, 1);
  assert.equal(missingInventory.comparison.overall?.candidate.missing, 1);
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
  const evaluate = () => observeComparison(comparisonInput(records, plan));
  const report = evaluate();
  const lifetime = present(report.works.find(work => work.acceptedLifetimeUsage?.unattributed.trials === 1)?.acceptedLifetimeUsage);
  assert.equal(lifetime.total, null);
  assert.equal(lifetime.byModel['gpt-6.2-sol'].total?.total, 70);
  assert.equal(lifetime.byModel['gpt-6.2-astra'].total, null);
  assert.equal(report.usage.byModel['gpt-6.2-sol'].total?.total, 340);
  const models = report.comparison.byModel;
  assert.equal(models['gpt-6.2-sol'].candidate.measured, 2);
  assert.equal(models['gpt-6.2-sol'].candidate.median, 70);
  assert.equal(models['gpt-6.2-sol'].reduction, null);
  assert.equal(models['gpt-6.2-astra'].candidate.missing, 1);
  unbound.model = 'gpt-6.2-sol';
  for (const field of ['speed', 'effort'] as const) {
    const value = unbound[field];
    delete unbound[field];
    const affected = evaluate().comparison.byModel['gpt-6.2-sol'];
    assert.equal(affected.candidate.measured, 1);
    assert.equal(affected.candidate.missing, 1);
    Object.assign(unbound, { [field]: value });
  }
});

test('legacy ledger target values do not override corroborated observation metadata', () => {
  const verified = observeTeam(input([makeRecord('legacy-target')])).works[0].trials[0].target;
  assert.ok(verified);
  for (const legacy of ['', 'a'.repeat(40)]) {
    const record = makeRecord('legacy-target');
    record.work.attempts[0].targetId = legacy;
    const received = observeTeam(input([record]));
    assert.equal(received.usage.total?.total, 120);
    assert.equal(received.groups.product.accepted, 1);
    assert.equal(received.works[0].trials[0].target, verified);
    delete record.measurement.attempts[0].targetId;
    assert.equal(observeTeam(input([record])).works[0].trials[0].target, null);
  }
  const conflict = makeRecord('target-conflict');
  conflict.work.attempts[0].targetId = key('other-confirmed-target');
  assert.throws(() => observeTeam(input([conflict])), /trial target conflict/);
});

test('counter conflicts cannot release overlapping claims into daily, accepted or trend totals', () => {
  const counter = (id: string, rows: Counter[], scope: 'exclusive' | 'inclusive' = 'exclusive') => {
    const record = operational(id);
    record.work.attempts[0].ended = 160;
    record.measurement.acceptedAt = 165;
    record.measurement.attempts[0].usage = { source: 'codex-counter', mode: 'cumulative', scope, complete: false, rows };
    return record;
  };
  const span = (name: string, from: number, to: number, value: number, counterGeneration?: string) => ({
    id: key(name), from, to, sameGeneration: true, counterGeneration,
    before: counts(value, 0, 0), after: counts(value + to - from, 0, 0),
  });
  const point = { id: key('shared-point'), from: 130, before: counts(20, 0, 0) };
  const a = counter('left', [span('first', 110, 137, 0), point]);
  const b = counter('right', [span('second', 124, 151, 14), point]);
  const third = counter('extra', [{ ...point, from: 131 }], 'inclusive');
  const independent = operational('separate', 8, 1);
  const check = (records: Sample[]) => {
    const data = input([...records, independent]);
    const result = runObservation(data);
    assert.equal(result.status, 0, result.stderr);
    const report = parseReport(result.stdout);
    const keys = arrayField(report, 'usage', 'observationKeys');
    assert.equal(field(report, 'usage', 'total'), null);
    assert.equal(field(report, 'usage', 'observed', 'total'), 9);
    assert.equal(keys.length, 1);
    assert.ok(arrayField(report, 'usage', 'reasons').includes('overlap'));
    assert.deepEqual(arrayField(report, 'works').flatMap(entry => arrayField(entry, 'acceptedLifetimeUsage', 'observationKeys')), keys);
    assert.equal(field(report, 'trends', 'cohorts', 0, 'acceptedLifetimeTokens', 'measured'), 1);
    assert.equal(field(report, 'candidate'), null);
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
  const snapshot = (value: number) => counts(value, 0, 0);
  const change = { id: key('first-notice'), from: 105, to: 130, sameGeneration: true,
    before: snapshot(100), after: snapshot(120) };
  const unchanged = { id: key('next-notice'), from: 130, to: 140, sameGeneration: true,
    before: snapshot(120), after: snapshot(120) };
  trial.usage = { source: 'codex-counter', scope: 'exclusive', mode: 'cumulative', complete: true,
    rows: [unchanged, change, unchanged] };
  const report = observeTeam(input([record]));
  assert.equal(report.usage.total?.total, 20);
  assert.equal(report.works[0].acceptedLifetimeUsage?.total?.total, 20);
  const duplicate = operational('same-origin-event', 20, 0);
  present(duplicate.measurement.attempts[0].usage).rows[0].id = change.id;
  const disputed = observeTeam(input([record, duplicate]));
  assert.equal(disputed.usage.total, null);
  assert.ok(disputed.usage.reasons.includes('conflicting_id'));
  assert.ok(disputed.usage.observed === null || disputed.usage.observed?.total === 0);
});

test('only independent generation evidence separates simultaneous claims in both projections', () => {
  const sample = (name: string, from: number, to: number, generation: string) => {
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
  const rows = counterRows(a.measurement.attempts[0]);
  const evaluate = () => observeTeam(input([tail, b, a]));
  assert.equal(evaluate().usage.total?.total, 87);
  rows.push({ id: key('proof'), from: 125, before: counts(25, 0, 0), counterGeneration: key('epoch-b') });
  const held = evaluate();
  assert.equal(held.usage.observed?.total, 7);
  assert.equal(held.trends.cohorts[0].acceptedLifetimeTokens.median, 7);
  assert.equal(held.trends.cohorts[0].acceptedLifetimeTokens.missing, 2);
  rows[1] = { ...rows[0], after: counts(55, 0, 0) };
  const other = evaluate();
  assert.equal(other.usage.observed?.total, 37);
  assert.equal(other.usage.total, null);
  assert.equal(other.trends.cohorts[0].acceptedLifetimeTokens.measured, 2);
});
