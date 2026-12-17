import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runObservation } from './helpers/observation-cli.mjs';
import { newWork, readLedger, reserve, settle, updateLedger } from '../scripts/lib/work.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { observeWorkRecords, projectLedger } from '../scripts/lib/work-observation.mjs';

const project = sha256('project');
const targetId = sha256('target');
const end = Date.parse('2026-12-16T06:00:00+09:00');
const start = end - 86_400_000;
const window = { kind: 'daily', endDate: '2026-12-16' };
const batch = (...jobs) => ({ schemaVersion: 1, scopeId: sha256('all'), inventoryComplete: true, window, jobs });
const counts = input => ({ input, output: 0 });

function job(workId, value = 17, began = start + 10) {
  const ledger = newWork(workId, {}, began);
  reserve(ledger, { id: 'trial', role: 'parent', agent: 'private-agent', writes: ['private/file'] }, began);
  settle(ledger, 'trial', 'completed', began + 100);
  return {
    project, workId, ledger, category: 'product', difficulty: 'specified', inventoryComplete: true,
    acceptedAt: began + 101, acceptedTarget: targetId,
    attempts: [{ id: 'trial', targetId, verified: true, modelEvidence: sha256(workId),
      model: 'gpt-6.3-astra', effort: 'high', speed: 'standard',
      usage: { source: 'codex-turn', mode: 'events', scope: 'exclusive', complete: true,
        rows: [{ id: sha256(workId + '-event'), at: began + 50, counts: counts(value) }] } }],
  };
}

test('selected ledger projection and CLI preserve v1 keys, evidence, and private fields stay local', t => {
  const entry = job('private-job');
  entry.ledger.attempts[0].notes = 'private-note';
  const dir = mkdtempSync(join(tmpdir(), 'observation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(projectLedger(readLedger(dir)), null);
  writeFileSync(join(dir, 'work.json'), 'null');
  assert.throws(() => readLedger(dir), /invalid ledger/);
  rmSync(join(dir, 'work.json'));
  updateLedger(dir, () => entry.ledger);
  const work = projectLedger(readLedger(dir));
  assert.doesNotMatch(JSON.stringify(work), /private-agent|private-note|private\/file|dependsOn|budget/);
  const { project, workId, ledger, ...measurement } = entry;
  const original = { schemaVersion: 1, scopeId: batch().scopeId, period: { start, end },
    records: [{ project, work: ledger, measurement }], inventoryComplete: true };
  const standard = runObservation(original);
  const projected = runObservation(batch({ ...entry, ledger: work }, entry), ['--from-work']);
  assert.equal(standard.status, 0, standard.stderr);
  assert.equal(projected.status, 0, projected.stderr);
  assert.doesNotMatch(projected.stdout, /private|dependsOn|writes|budget/);
  const { intake, ...report } = JSON.parse(projected.stdout);
  assert.deepEqual(intake, { ledgers: 1, issues: [] });
  assert.deepEqual(report, JSON.parse(standard.stdout));
  assert.equal(report.usage.total.total, 17);
  assert.equal(report.trends.cohorts[0].byParent['gpt-6.3-astra/high/standard'].acceptedLifetimeTokens.median, 17);
  assert.equal(report.comparison, null);
  assert.equal(report.candidate, null);
  const explicit = batch(entry);
  delete explicit.window;
  explicit.period = { start, end };
  assert.deepEqual(observeWorkRecords(explicit), JSON.parse(projected.stdout));
});

test('failed, stopped, unaccepted, missing usage and inaccessible ledgers are independent', () => {
  const jobs = ['failed', 'stopped', 'unaccepted'].map((outcome, i) => {
    const entry = job(outcome, i + 1);
    delete entry.acceptedAt;
    if (i !== 2) entry.ledger.attempts[0].state = outcome;
    entry.outcomeHistory = [{ at: start + 115, outcome }, { at: end, outcome: 'unknown' }];
    return entry;
  });
  const old = job('old');
  const legacy = { project, workId: old.workId, ledger: old.ledger };
  const missing = { project, workId: 'inaccessible', ledger: projectLedger(null) };
  const input = batch(...jobs, missing, legacy, missing);
  const report = observeWorkRecords(input);
  assert.deepEqual(report, observeWorkRecords(batch(...input.jobs.toReversed())));
  assert.deepEqual(report.trends.cohorts.find(c => c.category === 'product').outcomes,
    { failed: 1, stopped: 1, unaccepted: 1 });
  assert.equal(report.stages.parent.failed, 1);
  assert.equal(report.stages.parent.stopped, 1);
  assert.equal(report.usage.observed.total, 6);
  assert.equal(report.usage.total, null);
  assert.equal(report.groups.unknown.byOutcome.unknown.works, 1);
  assert.equal(report.trends.inventoryComplete, false);
  assert.equal(report.works.length, 4);
  assert.deepEqual(report.intake.issues.map(i => i.reason), ['ledger-unavailable', 'usage-source-unavailable']);
  assert.equal(report.intake.issues[1].trial, report.works.find(w => !w.category).trials[0].key);
  const restored = observeWorkRecords(batch(job(missing.workId)));
  assert.equal(report.intake.issues[0].work, restored.works[0].key);
  assert.equal(restored.key, report.key);
  assert.equal(observeWorkRecords(batch(missing)).usage.total, null);
  assert.equal(observeWorkRecords(batch()).usage.total.total, 0);
});

test('inclusive parent and repeated events use the same origin across projects and categories', () => {
  const item = job('parent');
  const parent = item.attempts[0];
  parent.usage.scope = 'inclusive';
  reserve(item.ledger, { id: 'child', role: 'worker', agent: 'other' }, start + 20);
  settle(item.ledger, 'child', 'failed', start + 100);
  const child = { ...structuredClone(parent), id: 'child', parent: 'trial', model: 'gpt-6.2-sol' };
  child.usage.scope = 'exclusive';
  child.usage.rows.push(structuredClone(child.usage.rows[0]));
  item.attempts.push(child);
  const overhead = job('tooling', 7);
  overhead.category = 'harness';
  const report = observeWorkRecords(batch(item, overhead));
  assert.equal(report.groups.product.byOutcome.accepted.periodUsage.observed.total, 17);
  assert.equal(report.groups.harness.byOutcome.accepted.periodUsage.total.total, 7);
  assert.equal(report.usage.observed.total, 24);
  assert.equal(report.usage.total, null);
  assert.ok(report.usage.reasons.includes('non_exclusive'));
  assert.equal(report.stages.worker.failed, 1);
  const trials = report.works.find(w => w.category === 'product').trials;
  assert.equal(trials.find(t => t.role === 'worker').parent, trials.find(t => t.role === 'parent').key);
  overhead.project = sha256('other');
  overhead.attempts[0].usage = structuredClone(child.usage);
  const duplicate = observeWorkRecords(batch(item, overhead));
  assert.equal(duplicate.usage.observed, null);
  assert.equal(duplicate.usage.total, null);
  assert.equal(duplicate.usage.observationKeys.length, 0);
});

test('JST Wednesday recomputes cumulative boundaries, events and acceptance from original records', () => {
  const counter = job('counter', 1, start - 50);
  counter.attempts[0].usage = { source: 'codex-counter', mode: 'cumulative', scope: 'exclusive', complete: true,
    rows: [{ id: sha256('counter'), from: start - 50, to: start + 50, sameGeneration: true,
      before: counts(80), after: counts(100) }] };
  const next = job('tomorrow', 2, end - 50);
  const data = batch(counter, next);
  const daily = observeWorkRecords(data);
  assert.deepEqual(daily.period, { start, end });
  assert.ok(daily.usage.reasons.includes('boundary'));
  assert.equal(daily.usage.total, null);
  assert.equal(daily.trends.cohorts[0].acceptedLifetimeTokens.median, 20);
  const weekly = observeWorkRecords({ ...data, window: { ...window, kind: 'weekly' } });
  assert.equal(weekly.period.start, Date.parse('2026-12-09T06:00:00+09:00'));
  assert.equal(weekly.usage.total.total, 20);
  assert.notEqual(weekly.key, daily.key);
  const tomorrow = observeWorkRecords({ ...data, window: { ...window, endDate: '2026-12-17' } });
  assert.equal(tomorrow.usage.total.total, 2);
  assert.equal(tomorrow.trends.cohorts[0].outcomes.accepted, 1);
});

test('projection rejects malformed values before serializing the ledger', () => {
  const { ledger } = job('safe');
  for (const key of ['id', 'role', 'kind', 'state', 'started', 'ended']) {
    for (const value of ['private/path', { path: 'private/path' }]) {
      assert.throws(() => projectLedger({ ...ledger, attempts: [{ ...ledger.attempts[0], [key]: value }] }),
        /^Error: invalid ledger trial$/);
    }
  }
});

test('non-digest targets stay local and allow corroborated supplements', () => {
  for (const legacy of ['', 'a'.repeat(40), 'private/path', { path: 'private/path' }]) {
    const entry = job('legacy');
    entry.ledger.attempts[0].targetId = legacy;
    assert.equal(projectLedger(entry.ledger).attempts[0].targetId, undefined);
    const report = observeWorkRecords(batch(entry));
    assert.equal(report.usage.total.total, 17);
    assert.ok(report.works[0].trials[0].target);
    delete entry.attempts[0].targetId;
    assert.equal(observeWorkRecords(batch(entry)).works[0].trials[0].target, null);
  }
});

test('daily parent settings span earlier days, exclude post-acceptance activity and never infer a model', () => {
  const prior = job('prior', 5, start - 200);
  prior.acceptedAt = start + 1;
  const report = observeWorkRecords(batch(prior));
  assert.equal(report.works[0].trials.length, 0);
  assert.deepEqual(report.trends.cohorts[0].byParent['gpt-6.3-astra/high/standard'].workKeys, [report.works[0].key]);
  const mixed = job('switched', 5, start - 200);
  mixed.acceptedAt = start + 110;
  const additional = job('later', 7);
  reserve(mixed.ledger, { id: 'later', role: 'parent', task: 'resume', agent: 'other' }, start + 10);
  settle(mixed.ledger, 'later', 'completed', start + 110);
  mixed.attempts.push({ ...additional.attempts[0], id: 'later', model: 'gpt-6.2-sol' });
  const unknown = job('unknown');
  unknown.attempts[0].verified = false;
  const partial = job('partial');
  partial.inventoryComplete = false;
  const ordinary = job('ordinary');
  const isolated = { ...job('isolated'), isolated: true };
  const registered = { ...job('registered'), arm: 'B63' };
  const data = batch(mixed, unknown, partial, ordinary, isolated, registered);
  const { byParent } = observeWorkRecords(data).trends.cohorts[0];
  assert.equal(byParent.mixed.acceptedLifetimeTokens.median, 12);
  assert.equal(byParent.unknown.acceptedLifetimeTokens.measured, 1);
  assert.equal(byParent.unknown.acceptedLifetimeTokens.missing, 1);
  assert.equal(byParent['gpt-6.3-astra/high/standard'].acceptedLifetimeTokens.measured, 1);
  const incomplete = structuredClone(mixed);
  incomplete.attempts[1].model = incomplete.attempts[0].model;
  delete incomplete.attempts[1].speed;
  assert.ok(observeWorkRecords(batch(incomplete)).trends.cohorts[0].byParent['gpt-6.3-astra/high/unknown']);
  mixed.acceptedAt = start;
  const after = observeWorkRecords(batch(mixed));
  assert.equal(after.usage.total.total, 7);
  assert.equal(after.trends.cohorts[0].byParent['gpt-6.3-astra/high/standard'].acceptedLifetimeTokens.median, 5);
});

test('strict comparison evidence and candidate key survive projection, unavailable inputs block nomination', () => {
  const jobs = ['one','two'].flatMap(match => ['A','B'].map(arm => {
    const item = job(match + arm);
    Object.assign(item.attempts[0], { model: 'gpt-6.2-sol', effort: arm === 'A' ? 'xhigh' : 'high' });
    return { ...item, arm, match: sha256(match), interventions: arm === 'A' ? 0 : 1, transcriptions: 0,
      quality: { requiredChecks: 'passed', followupMs: 10, severity: 'none', regressions: 0, reopened: 0, incorrectDecisions: 0 } };
  }));
  const comparison = { base: 'A', candidate: 'B', followupMs: 10, minPairs: 2, inventoryComplete: true };
  const data = { ...batch(...jobs), comparison };
  const report = observeWorkRecords(data);
  const original = observeTeam({ schemaVersion: 1, scopeId: data.scopeId, inventoryComplete: true,
    period: { start, end }, comparison, records: jobs.map(({ project, ledger, workId, ...measurement }) =>
      ({ project, work: ledger, measurement })) });
  assert.equal(report.comparison.matched, 2);
  assert.ok(report.candidate?.key);
  assert.deepEqual(report.candidate, original.candidate);
  assert.deepEqual(report.trends.cohorts, []);
  const { inventoryComplete, ...plan } = comparison;
  for (const [periodComplete, registration, eligible] of [
    [true, {}, true], [false, {}, false],
    [true, { inventoryComplete: false }, false], [false, { inventoryComplete: true }, true],
  ]) {
    const input = { ...data, inventoryComplete: periodComplete, comparison: { ...plan, ...registration } };
    const result = observeWorkRecords(input);
    assert.equal(result.candidate?.key ?? null, eligible ? report.candidate.key : null);
    assert.equal(result.usage.total?.total ?? null, periodComplete ? 68 : null);
  }
  const partial = observeWorkRecords({ ...data, jobs: [...jobs, { project, workId: 'missing', ledger: null }] });
  assert.equal(partial.candidate, null);
  assert.equal(partial.comparison.overall.reduction, null);
});

test('ambiguous or malformed inputs fail closed, without disclosing the original record', () => {
  const item = job('private-job');
  for (const invalid of [
    { ...batch(), window: { kind: 'weekly', endDate: '2026-12-17' } },
    { ...batch(), window: { kind: 'daily', endDate: '2026-02-30' } },
    { ...batch(), period: { start, end } },
    { ...batch(), records: [] },
    batch({ ...item, workId: 'other' }),
    batch({ ...item, attempts: [{ id: 'missing' }] }),
    batch({ ...item, ledger: null }),
    batch(item, { project, workId: item.workId, ledger: null }),
    batch({ ...item, arm: 'A63High' }),
    batch({ ...item, measurement: {} }),
  ]) assert.throws(() => observeWorkRecords(invalid));
  const valid = JSON.stringify(batch(item));
  const padded = valid.padEnd(2 * 1024 * 1024);
  assert.equal(runObservation(padded, ['--from-work']).status, 0);
  for (const input of [batch({ ...item, workId: 'other' }), Buffer.from([0xff]), padded + ' ']) {
    const result = runObservation(input, ['--from-work']);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), 'Invalid team observation input. See docs/team-observation.md.');
  }
  assert.equal(runObservation(batch(item), ['--from-work', 'private-path']).status, 2);
  assert.equal(runObservation({ ...batch(item), period: { start, end }, records: [] }).status, 2);
});

test('documented projection hides malformed ledger contents and feeds normal records to the CLI', t => {
  const doc = readFileSync(new URL('../docs/team-observation.md', import.meta.url), 'utf8');
  const example = doc.match(/@'\r?\n([\s\S]*?)\r?\n'@ \| node --input-type=module - /)[1];
  const dir = mkdtempSync(join(tmpdir(), 'work-example-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = () => spawnSync(process.execPath, ['--input-type=module', '-', dir], {
    cwd: new URL('../', import.meta.url), input: example, encoding: 'utf8',
  });
  const at = Date.parse('2026-12-15T14:00:00+09:00');
  const ledger = newWork('sample', {}, at - 1);
  reserve(ledger, { id: 'trial1', role: 'parent', agent: 'private' }, at - 1);
  settle(ledger, 'trial1', 'completed', at + 1);
  updateLedger(dir, () => ledger);
  const ok = project();
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(runObservation(ok.stdout, ['--from-work']).stdout).usage.observed.total, 120);
  writeFileSync(join(dir, 'work.json'), 'PRIVATE-BROKEN-LEDGER');
  const bad = project();
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.equal(bad.stderr.trim(), 'Unable to prepare team observation.');
});
