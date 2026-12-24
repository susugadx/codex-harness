import test from 'node:test';
import assert from 'node:assert/strict';
import { present, observeComparison, type Sample, key, makeRecord, input,
  plan, comparisonInput, matched } from './helpers/team-observation-fixture.mts';

test('adverse quality comparisons require equal follow-up; actual regressions block adoption', () => {
  const records = matched();
  records[1].measurement.quality.followupMs = 2000;
  records[1].measurement.quality.regressions = 1;
  const unmatchedWindow = observeComparison(comparisonInput(records, plan));
  assert.equal(unmatchedWindow.comparison.quality, 'unconfirmed');
  assert.equal(unmatchedWindow.candidate, null);
  for (const record of records) Object.assign(record.measurement.quality, {
    followupMs: 1000, regressions: 1, reopened: 1, severity: 'major',
  });
  const equalRegression = observeComparison(comparisonInput(records, plan));
  assert.equal(equalRegression.comparison.quality, 'regression-present');
  assert.equal(equalRegression.candidate, null);
});

test('an explicit failed gate remains visible even with target confirmation and no matched pair', () => {
  const record = makeRecord('no-baseline', 80, 20, 'B');
  record.measurement.quality.requiredChecks = 'failed';
  const result = observeComparison(comparisonInput([record], plan)).comparison;
  assert.equal(result.matched, 0);
  assert.equal(result.quality, 'gate-failed');
});

test('gates fail before cohort deterioration, even with complete matched pairs', () => {
  const records = matched();
  records[1].measurement.interventions = 8;
  for (const record of records) record.measurement.quality.requiredChecks = 'failed';
  let result = observeComparison(comparisonInput(records, plan));
  assert.equal(result.comparison.quality, 'gate-failed');
  assert.equal(result.comparison.cohorts[0].quality, 'gate-failed');
  assert.equal(result.candidate, null);
  for (const record of records.filter(record => record.measurement.arm === 'B')) {
    record.measurement.quality.requiredChecks = 'passed';
  }
  result = observeComparison(comparisonInput(records, plan));
  assert.equal(result.comparison.quality, 'gate-failed');
  assert.equal(result.candidate, null);
});

test('a failed baseline gate suppresses a candidate arising from another matched pair', () => {
  const records = matched();
  records[0].measurement.quality.requiredChecks = 'failed';
  records[3].measurement.interventions = 2;
  const result = observeComparison(comparisonInput(records, plan));
  assert.equal(result.comparison.quality, 'gate-failed');
  assert.equal(result.candidate, null);
});

test('the same adverse evidence produces one candidate key across observation scopes', () => {
  const records = matched();
  records[1].measurement.interventions = 1;
  const team = observeComparison(comparisonInput(records, plan));
  const project = observeComparison({ ...input(records), scopeId: key('one-project'), comparison: plan });
  assert.notEqual(team.key, project.key);
  assert.equal(present(team.candidate).key, present(project.candidate).key);
});

test('known unresolved major regressions stay with the original work', () => {
  const records = matched();
  const quality = records[1].measurement.quality;
  Object.assign(quality, { severity: 'major', regressions: 1 });
  const evaluate = () => observeComparison(comparisonInput(records, plan));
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
  const unrelatedPair = observeComparison(comparisonInput([...records, unassigned], plan));
  assert.equal(unrelatedPair.comparison.unresolvedMajor, true);
  assert.equal(unrelatedPair.candidate, null);
});

test('a regression on both arms stays visible alongside increased interventions', () => {
  const records = matched();
  for (const record of records.slice(0, 2)) {
    Object.assign(record.measurement.quality, { regressions: 1, severity: 'minor' });
  }
  records[1].measurement.interventions = 1;
  const evaluate = () => observeComparison(comparisonInput(records, plan));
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

test('resolved severity alone is not evidence of a regression or reopening', () => {
  const records = matched();
  for (const record of records) {
    Object.assign(record.measurement.quality, { severity: 'major', unresolvedMajor: false, regressions: 0, reopened: 0 });
  }
  records[1].measurement.interventions = 1;
  const result = observeComparison(comparisonInput(records, plan));
  assert.equal(result.comparison.quality, 'worsened');
  assert.equal(result.comparison.regressionsPresent, false);
  assert.equal(result.comparison.sharedRegression, false);
  assert.ok(result.candidate);
});

test('candidate blockers retain adverse observations from other matched work', () => {
  const records = matched();
  records[3].measurement.interventions = 3;
  const evaluate = () => observeComparison(comparisonInput(records, plan));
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

test('a candidate requires known major-finding status for its matched pair', () => {
  const records = matched();
  records[1].measurement.interventions = 1;
  const quality = records[1].measurement.quality;
  const evaluate = () => observeComparison(comparisonInput(records, plan));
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
  assert.notEqual(present(anotherPair.candidate).key, present(normal.candidate).key);
  records[3].measurement.interventions = 0;
  quality.unresolvedMajor = false;
  assert.equal(present(evaluate().candidate).key, present(normal.candidate).key);
});

test('regressions confirmed in shorter tracking windows still block a separate candidate', () => {
  const records = matched();
  records[3].measurement.interventions = 3;
  const evaluate = () => observeComparison(comparisonInput(records, plan));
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
  const evaluate = (works: Sample[], scope: string) => observeComparison({ ...input(works), scopeId: key(scope), comparison: plan });
  const first = evaluate(records, 'first-project');
  const second = evaluate([...records.slice(2), ...extra], 'second-project');
  const expanded = evaluate([...records, ...extra], 'all-projects');
  assert.equal(expanded.comparison.adverseEvidence.length, 4);
  assert.notEqual(present(first.candidate).key, present(second.candidate).key);
  const selected = [first, second].find(report => present(report.candidate).key === present(expanded.candidate).key);
  assert.ok(selected);
  assert.deepEqual(present(expanded.candidate).evidence.slice(1), present(selected.candidate).evidence.slice(1));
  assert.equal(present(expanded.candidate).evidence.length, 3);
});

test('measured operator burden remains visible when follow-up is incomplete', () => {
  const records = matched();
  records[1].measurement.interventions = 3;
  const evaluate = () => observeComparison(comparisonInput(records, plan));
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
  assert.notEqual(present(distinct.candidate).key, present(baseline.candidate).key);
  assert.ok(present(distinct.candidate).evidence.slice(1).every(id => !present(baseline.candidate).evidence.includes(id)));
});

test('an unconfirmed other-plan reference cannot hide a known gate failure', () => {
  const main = matched();
  main[1].measurement.interventions = 1;
  const baseline = makeRecord('other-plan-b', 80, 20, 'B');
  const candidate = makeRecord('other-plan-b63', 56, 14, 'B63');
  candidate.measurement.match = baseline.measurement.match;
  baseline.measurement.quality.requiredChecks = 'failed';
  const evaluate = () => observeComparison(comparisonInput([...main, baseline, candidate], plan));
  assert.equal(evaluate().comparison.overall?.reduction, 0.3);
  assert.ok(evaluate().candidate);
  const alterations = [['category', 'harness'], ['category', null], ['difficulty', 'specified'],
    ['acceptedTarget', key('unconfirmed-other-target')], ['acceptedAt', 205]] as const;
  for (const [attribute, changed] of alterations) {
    const original = candidate.measurement[attribute];
    Object.assign(candidate.measurement, { [attribute]: changed });
    const result = evaluate();
    assert.equal(result.comparison.quality, 'gate-failed');
    assert.equal(result.comparison.overall?.reduction, null);
    assert.equal(result.candidate, null);
    Object.assign(candidate.measurement, { [attribute]: original });
  }
});
