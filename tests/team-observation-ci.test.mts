import test from 'node:test';
import assert from 'node:assert/strict';
import { runObservation } from './helpers/observation-cli.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { present, observeComparison, type External, key, supportTarget, window,
  counts, makeRecord, input, plan, comparisonInput, matched } from './helpers/team-observation-fixture.mts';

function emptyCi(source: External['usage']['source'], ended: number, coverage: { completeThrough?: number } = {}): External {
  return {
    id: 'ci', role: 'ci', state: 'completed', started: 140, ended, targetId: supportTarget,
    usage: { source, scope: 'exclusive', mode: 'events', complete: true, ...coverage, rows: [] },
  };
}

test('only explicitly evidenced non-AI CI is excluded from conditions and model mix', () => {
  const records = matched();
  for (const record of records) record.measurement.external = [emptyCi('approved-record', 144)];
  const ordinaryCi = observeComparison(comparisonInput(records, plan));
  assert.equal(ordinaryCi.comparison.overall?.reduction, 0.3);
  present(records[0].measurement.external)[0].usage.completeThrough = 143;
  assert.equal(observeComparison(comparisonInput(records, plan)).comparison.matched, 1);
  present(records[0].measurement.external)[0].usage.completeThrough = 144;
  assert.equal(observeComparison(comparisonInput(records, plan)).comparison.matched, 2);
  for (const record of records) {
    const ci = present(record.measurement.external)[0];
    Object.assign(ci, { verified: true, model: 'gpt-6.2-sol', modelEvidence: key('proof'), effort: 'high',
      speed: record.measurement.arm === 'B' ? 'fast' : 'standard' });
    ci.usage.rows.push({ id: key(record.work.workId + '-ci-usage'), at: 141, counts: counts(8, 0, 2) });
  }
  assert.equal(observeComparison(comparisonInput(records, plan)).comparison.matched, 0);
});

test('whole-run evidence can classify non-AI CI even across the acceptance cutoff', () => {
  const records = matched();
  for (const record of records) record.measurement.external = [{
    id: 'non-ai-followup', role: 'ci', state: 'completed', started: 140, ended: 160, targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
      completeThrough: 160, rows: [] },
  }];
  const evaluate = () => observeComparison(comparisonInput(records, plan)).comparison;
  assert.equal(evaluate().matched, 2);
  assert.equal(evaluate().overall?.reduction, 0.3);
  present(records[0].measurement.external)[0].usage.completeThrough = 145;
  assert.equal(evaluate().matched, 1);
});

test('zero in a clipped window does not imply the whole CI trial was non-AI', () => {
  const record = makeRecord();
  record.measurement.external = [emptyCi('approved-record', 160, { completeThrough: 150 })];
  const period = { start: 140, end: 150 };
  const evaluate = () => observeTeam(input([record], period));
  const partial = evaluate();
  assert.equal(partial.usage.total?.total, 0);
  assert.equal(partial.usage.byModel.unknown.total?.total, 0);
  assert.equal(partial.usage.byModel['non-ai-ci'], undefined);
  present(record.measurement.external)[0].usage.completeThrough = 160;
  const full = evaluate();
  assert.equal(full.usage.total?.total, 0);
  assert.equal(full.usage.byModel['non-ai-ci'].total?.total, 0);
  assert.equal(full.usage.byModel.unknown, undefined);
});

test('CI with unverified or unrecognized model evidence stays outside the non-AI group', () => {
  const records = matched();
  const ci = emptyCi('approved-record', 160);
  records[1].measurement.external = [ci];
  const evaluate = () => observeComparison(comparisonInput(records, plan));
  assert.equal(evaluate().comparison.matched, 2);
  assert.equal(evaluate().usage.byModel['non-ai-ci'].total?.total, 0);
  const checkUnknown = () => {
    const result = evaluate();
    assert.equal(result.comparison.matched, 1);
    assert.equal(result.comparison.overall, null);
    assert.equal(result.comparison.byModel['gpt-6.2-sol'].candidate.measured, 2);
    assert.equal(result.comparison.byModel['gpt-6.2-sol'].reduction, null);
    assert.equal(result.usage.byModel['non-ai-ci'], undefined);
    assert.equal(result.usage.byModel.unknown.total?.total, 0);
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

test('complete zero-use CI accepts documented sources but keeps invalid coverage unknown', () => {
  const records = matched();
  for (const record of records) record.measurement.external = [emptyCi('codex-turn', 144)];
  const evaluate = () => observeComparison(comparisonInput(records, plan));
  const documented = evaluate();
  assert.equal(documented.usage.byModel['non-ai-ci'].total?.total, 0);
  assert.equal(documented.comparison.matched, 2);
  assert.equal(documented.comparison.overall?.reduction, 0.3);
  const affected = present(records[0].measurement.external)[0].usage;
  Object.assign(affected, { source: 'unrecognized' });
  const unrecognized = evaluate();
  assert.equal(unrecognized.comparison.matched, 1);
  assert.equal(unrecognized.usage.byModel.unknown.total, null);
  affected.source = 'codex-turn';
  affected.completeThrough = 143;
  const incomplete = evaluate();
  assert.equal(incomplete.comparison.matched, 1);
  assert.equal(incomplete.usage.byModel.unknown.total, null);
});

test('explicit CI model fields keep verified zero usage outside non-AI CI', () => {
  const records = matched();
  const ci = emptyCi('codex-turn', 144);
  records[1].measurement.external = [ci];
  const evaluate = () => observeComparison(comparisonInput(records, plan));
  const omitted = evaluate();
  assert.equal(omitted.comparison.matched, 2);
  assert.equal(omitted.usage.byModel['non-ai-ci'].total?.total, 0);

  for (const [field, value] of [
    ['verified', false], ['verified', null], ['model', null],
    ['modelEvidence', null], ['effort', null], ['speed', null],
  ] as const) {
    Object.assign(ci, { [field]: value });
    const scenario = field + '=' + value;
    const result = evaluate();
    assert.equal(result.comparison.matched, 1, scenario);
    assert.equal(result.comparison.byModel['gpt-6.2-sol'].reduction, null, scenario);
    assert.equal(result.usage.byModel.unknown.total?.total, 0, scenario);
    assert.equal(result.usage.byModel['non-ai-ci'], undefined, scenario);
    delete ci[field];
  }
});

test('the CLI rejects a string in the CI model verification flag', () => {
  const records = matched();
  const ci = emptyCi('codex-turn', 144);
  records[1].measurement.external = [ci];
  Object.assign(ci, { verified: 'false' });
  const invalid = runObservation(comparisonInput(records, plan));
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
});
