import test from 'node:test';
import assert from 'node:assert/strict';
import { runObservation } from './helpers/observation-cli.mjs';
import { reserve, settle } from '../scripts/lib/work.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { eventRows, observeComparison, field, arrayField, parseReport, type PartialSample,
  key, counts, makeRecord, input, plan, comparisonInput, matched, operational } from './helpers/team-observation-fixture.mts';

test('ordinary work with distinct targets informs trends without affecting strict comparison or selection', () => {
  const pair = matched();
  pair[1].measurement.transcriptions = 2;
  const compare = (records: PartialSample[]) => observeComparison(comparisonInput(records, plan));
  const strict = compare(pair);
  assert.ok(strict.candidate);
  const a = operational('ordinary-a', 30, 10);
  const b = operational('ordinary-b', 50, 20);
  b.measurement.quality.requiredChecks = 'failed';
  b.measurement.interventions = 2;
  const uncertain: PartialSample = operational('ordinary-uncertain', 50, 20);
  delete uncertain.measurement.attempts[0].usage;
  delete uncertain.measurement.quality;
  const unaccepted: PartialSample = operational('unfinished');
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
  const { measurement: omitted, ...legacy } = operational('legacy');
  const data = { ...input([a, b, c, excluded, registration, other, legacy]), inventoryComplete: false };
  const result = runObservation(data);
  assert.equal(result.status, 0);
  const report = parseReport(result.stdout);
  assert.equal(field(report, 'comparison'), null);
  assert.equal(field(report, 'trends', 'inventoryComplete'), false);
  assert.deepEqual(arrayField(report, 'trends', 'cohorts').map(row =>
    [field(row, 'category'), field(row, 'difficulty'), field(row, 'outcomes')]), [
    ['harness', 'bounded', { accepted: 1 }],
    ['product', 'bounded', { accepted: 1 }],
    ['product', 'shared-contract', { accepted: 1 }],
    ['unknown', 'unknown', { unknown: 1 }],
  ]);
  Object.assign(excluded.measurement, { isolated: 'false' });
  assert.throws(() => observeTeam(data), /isolation/);
});

test('trend counts each acceptance in its period only, retains later workload separately', () => {
  const work = operational('cross-period');
  work.measurement.acceptedAt = 150;
  const later = structuredClone(work.measurement.attempts[0]);
  later.id = 'followup';
  eventRows(later)[0] = { id: key('later'), at: 180, counts: counts(3, 1, 2) };
  reserve(work.work, { id: later.id, role: 'parent', agent: 'team-lead', task: 'followup' }, 160);
  settle(work.work, later.id, 'completed', 195);
  work.measurement.attempts.push(later);
  const view = (start: number, end: number) => observeTeam(input([work], { start, end }));
  assert.equal(view(100, 150).trends.cohorts[0].acceptedLifetimeTokens.measured, 0);
  assert.equal(view(150, 160).trends.cohorts[0].acceptedLifetimeTokens.median, 120);
  assert.deepEqual(view(160, 200).trends.cohorts, []);
  assert.equal(view(160, 200).usage.total?.total, 5);
});
