import type { Counts } from '../scripts/lib/usage-measurement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runObservation } from './helpers/observation-cli.mts';
import { reserve, settle } from '../scripts/lib/work.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { present, observeComparison, counterRows, eventRows, field, arrayField,
  parseReport, type Sample, type PartialSample, key, supportTarget, counts, makeRecord, addFailure, input, plan, comparisonInput, matched } from './helpers/team-observation-fixture.mts';

test('CLI output and rejection discard unapproved raw fields, IDs, and errors', () => {
  const record = makeRecord('opaque-credential-do-not-print');
  Object.assign(record.work.attempts[0], { notes: 'PRIVATE-TRANSCRIPT' });
  Object.assign(present(record.measurement.attempts[0].usage), { originPath: 'C:\\Private\\Session' });
  const result = runObservation(input([record]));
  assert.equal(result.status, 0);
  assert.equal(field(parseReport(result.stdout), 'usage', 'total', 'total'), 120);
  assert.doesNotMatch(result.stdout, /PRIVATE-TRANSCRIPT|Private|credential|team-lead/);
  const rejected = runObservation('{"secret":"PRIVATE-TRANSCRIPT"');
  assert.equal(rejected.status, 2);
  assert.equal(rejected.stdout, '');
  assert.doesNotMatch(rejected.stderr, /PRIVATE-TRANSCRIPT/);
  const conflict = structuredClone(record);
  const changed = eventRows(conflict.measurement.attempts[0])[0].counts;
  changed.input = present(changed.input) + 1;
  assert.throws(() => observeTeam(input([record, conflict])), /conflicting work records/);
});

test('invalid token values fail closed at the CLI as distinct from unknown optional counts', () => {
  const record = makeRecord();
  eventRows(record.measurement.attempts[0])[0].counts.cachedInput = -1;
  const rejected = runObservation(input([record]));
  assert.equal(rejected.status, 2);
  assert.equal(rejected.stdout, '');
});

test('the CLI retains the sole exclusive child and its provenance when the parent includes it', () => {
  const record = makeRecord();
  addFailure(record);
  const [parent, child] = record.measurement.attempts;
  present(parent.usage).scope = 'inclusive';
  present(child.usage).rows = structuredClone(present(parent.usage).rows);
  const result = runObservation(input([record]));
  assert.equal(result.status, 0);
  const report = parseReport(result.stdout);
  assert.equal(field(report, 'usage', 'total'), null);
  assert.equal(field(report, 'usage', 'observed', 'total'), 120);
  const trials = arrayField(report, 'works', 0, 'trials');
  assert.equal(arrayField(trials[0], 'usage', 'observationKeys').length, 0);
  assert.equal(arrayField(trials[1], 'usage', 'observationKeys').length, 1);
});

test('malformed acceptance times are rejected instead of silently excluding observed work', () => {
  const record = makeRecord();
  Object.assign(record.measurement, { acceptedAt: '145' });
  const result = runObservation(input([record]));
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
});

test('an invalid comparison arm is rejected and partial execution conditions retain the verified model', () => {
  const record = makeRecord();
  delete record.measurement.attempts[0].speed;
  const result = observeTeam(input([record]));
  assert.equal(result.usage.total?.total, 120);
  assert.equal(result.usage.byModel['gpt-6.2-sol'].total?.total, 120);
  assert.equal(result.usage.byModel.unknown, undefined);
  assert.equal(result.works[0].trials[0].speed, null);
  Object.assign(record.measurement, { arm: 'b' });
  const invalid = runObservation(input([record]));
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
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
  assert.equal(calculate().usage.observed?.total, 8);
});

test('known classification errors fail closed while omitted fields stay unknown', () => {
  const record = makeRecord();
  delete record.measurement.difficulty;
  assert.equal(observeTeam(input([record])).works[0].difficulty, null);
  Object.assign(record.measurement, { difficulty: 'specifed' });
  const result = runObservation(input([record]));
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
});

test('malformed quality input is rejected and omitted quality is missing', () => {
  const records: PartialSample[] = matched();
  records[3].measurement.interventions = 1;
  const evaluate = () => (comparisonInput(records, plan));
  for (const value of ['failed', null, [], false]) {
    Object.assign(records[1].measurement, { quality: value });
    const result = runObservation(evaluate());
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /failed|quality observation/);
  }
  delete records[1].measurement.quality;
  const missing = observeComparison(evaluate());
  assert.equal(missing.works.find(work => work.evidence.requiredChecks === null)?.evidence.followupMs, null);
  records[1].measurement.quality = { requiredChecks: 'failed' };
  const failed = observeComparison(evaluate());
  assert.equal(failed.comparison.quality, 'gate-failed');
  assert.equal(failed.candidate, null);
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
  const evaluate = () => runObservation(input([record], { start: 110, end: 135 }));
  const outside = evaluate();
  assert.equal(outside.status, 0);
  const observed = parseReport(outside.stdout);
  assert.equal(field(observed, 'usage', 'observed', 'total'), 12);
  assert.equal(field(observed, 'usage', 'total'), null);
  assert.ok(arrayField(observed, 'usage', 'reasons').includes('invalid_row'));
  assert.equal(arrayField(observed, 'works', 0, 'trials', 0, 'usage', 'observationKeys').length, 1);
  source.rows[1].to = 115;
  const inside = evaluate();
  assert.equal(inside.status, 0);
  assert.equal(field(parseReport(inside.stdout), 'usage', 'observed'), null);
  Object.assign(source.rows[1], { before: 'malformed' });
  assert.equal(evaluate().status, 2);
});

test('CLI uses authorized generation keys for cumulative overlaps without exposing them', () => {
  const first = makeRecord('counter-first');
  const second = makeRecord('counter-second');
  const generation = key('verified-native-generation');
  const writeUsage = (record: Sample, id: string, from: number, to: number, before: number, after: number, counterGeneration: string) => {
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
    const value = runObservation(input([first, second]));
    assert.equal(value.status, 0, value.stderr);
    assert.ok(!value.stdout.includes(generation));
    return field(parseReport(value.stdout), 'usage');
  };
  const conflict = execute();
  assert.equal(field(conflict, 'observed'), null);
  assert.ok(arrayField(conflict, 'reasons').includes('overlap'));
  counterRows(second.measurement.attempts[0])[0].counterGeneration = key('another-generation');
  assert.equal(field(execute(), 'observed', 'total'), 40);
});

test('CLI rejects a non-boolean generation flag on a partially dated row', () => {
  const record = makeRecord('counter-bad-flag');
  record.measurement.attempts[0].usage = { source: 'codex-counter', scope: 'exclusive',
    mode: 'cumulative', complete: true, rows: [
      { id: key('counter-full'), from: 105, to: 140, sameGeneration: true, before: counts(0, 0, 0), after: counts(30, 0, 0) },
      { id: key('counter-uncertain'), from: 120, sameGeneration: true, before: counts(15, 0, 0) },
    ] };
  Object.assign(present(record.measurement.attempts[0].usage).rows[1], { sameGeneration: 'true' });
  const result = runObservation(input([record]));
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
});

test('CLI preserves an omitted continuity flag without inventing a reset', () => {
  const record = makeRecord('counter-no-inferred-reset');
  const attempt = record.measurement.attempts[0];
  const row = (name: string, from: number, to: number, before: Counts, after: Counts, sameGeneration?: boolean) =>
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
    const result = runObservation(input([record]));
    assert.equal(result.status, 0, result.stderr);
    return field(parseReport(result.stdout), 'usage');
  };
  assert.equal(field(observe(), 'observed'), null);
  marker.sameGeneration = false;
  assert.equal(field(observe(), 'observed', 'total'), 12);
});
