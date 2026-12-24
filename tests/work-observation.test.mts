import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerDirectory } from './helpers/ledger-directory.mts';
import { directRecord, runObservation } from './helpers/observation-cli.mts';
import { newWork, readLedger, reserve, settle, updateLedger } from '../scripts/lib/work.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { observeWorkRecords, projectLedger } from '../scripts/lib/work-observation.mjs';
import { field, parseReport, present } from './helpers/team-observation-fixture.mts';
import type { Job, Usage } from './helpers/work-evidence-fixture.mts';
import { ledgerRecord } from '../scripts/lib/work-trials.mjs';
import type { NewLedger } from '../scripts/lib/work.mjs';

const project = sha256('project');
const targetId = sha256('target');
const end = Date.parse('2026-12-16T06:00:00+09:00');
const start = end - 86_400_000;
const window = { kind: 'daily', endDate: '2026-12-16' };
const batch = (...jobs: unknown[]) => ({ schemaVersion: 1, scopeId: sha256('all'), inventoryComplete: true, window, jobs });
const counts = (input: number) => ({ input, output: 0 });

interface SampleJob extends Omit<Job, 'ledger'> {
  ledger: NewLedger;
  attempts: (NonNullable<Job['attempts']>[number] & { usage: Usage })[];
}

function job(workId: string, value = 17, began = start + 10): SampleJob {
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

test('編集予約の欠測を仕事・期間の網羅申告で補わない。旧入力と無変更の確認を維持', () => {
  const entry = structuredClone(job('edit'));
  const direct = () => observeTeam({ schemaVersion: 1, scopeId: sha256('all'), inventoryComplete: true,
    period: { start, end }, records: [directRecord(entry)] });
  for (const run of [direct, () => observeWorkRecords(batch(entry))]) {
    delete entry.ledger.editBase;
    entry.editCoverage = 'missing';
    const report = run();
    assert.equal(report.usage.total, null);
    assert.equal(report.works[0].acceptedLifetimeUsage?.total, null);
    assert.equal(report.trends.inventoryComplete, false);
    delete entry.editCoverage;
    assert.equal(run().usage.total?.total, 17);
    entry.ledger.editBase = 'a'.repeat(40);
    assert.equal(run().usage.total, null);
    entry.editCoverage = 'complete';
    assert.equal(run().usage.total?.total, 17);
    entry.editCoverage = 'unchanged';
    assert.equal(run().usage.total?.total, 17);
  }
});

test('編集の欠測がある期間でも別の分類の確定量を保ち、前期開始の欠測を同じ分類で見逃さない', () => {
  const current = job('current', 0);
  const gap = { ...job('gap', 5), editCoverage: 'missing', category: 'harness' };
  function totals(other: Job, inventoryComplete?: boolean) {
    const jobs = [current, other];
    const direct = observeTeam({ schemaVersion: 1, scopeId: sha256('all'), inventoryComplete,
      period: { start, end }, records: jobs.map(directRecord) });
    const report = observeWorkRecords({ ...batch(...jobs), inventoryComplete });
    assert.deepEqual(report.groups, direct.groups);
    assert.equal(report.usage.total, null);
    const { byDifficulty, byOutcome } = report.groups.product;
    return [byDifficulty.specified, byOutcome.accepted].map(group => group.periodUsage.total?.total ?? null);
  }
  assert.deepEqual(totals(gap, true), [0, 0]);
  assert.deepEqual(totals(gap, false), [null, null]);
  assert.deepEqual(totals(gap), [null, null]);
  assert.deepEqual(totals({ ...gap, category: 'product', difficulty: 'bounded' }, true), [0, null]);
  const prior = { ...job('prior', 5, start - 200), editCoverage: 'missing' };
  assert.deepEqual(totals(prior, true), [null, null]);
  assert.deepEqual(totals({ ...prior, category: 'harness' }, true), [0, 0]);
});

test('期間末以降に開始する仕事の予約欠測だけでは当期の網羅を落とさない', () => {
  for (const began of [start - 200, start - 10, end - 1, end, end + 1]) {
    const jobs = [job('current'), { ...job('other', 5, began), editCoverage: 'missing' }];
    const direct = observeTeam({ schemaVersion: 1, scopeId: sha256('all'), inventoryComplete: true,
      period: { start, end }, records: jobs.map(directRecord) });
    for (const report of [direct, observeWorkRecords(batch(...jobs))]) {
      assert.equal(report.trends.inventoryComplete, began >= end);
      assert.equal(report.usage.total?.total ?? null, began >= end ? 17 : null);
    }
  }
});

test('予約欠測は当人の内訳を保留し、別の旧仕事の期間内訳は全件申告に従う', () => {
  const known = { ...job('known', 0), inventoryComplete: false };
  const missing = { ...job('missing', 9), editCoverage: 'missing' };
  const report = observeWorkRecords(batch(known, missing));
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observed?.total, 9);
  const zero = report.works.find(work => work.usage.observed?.total === 0);
  assert.ok(zero);
  assert.equal(zero.usage.total?.total, 0);
  assert.equal(zero.acceptedLifetimeUsage?.total, null);
  assert.equal(report.works.find(work => work !== zero)?.usage.total, null);
  const partial = observeWorkRecords({ ...batch(known, missing), inventoryComplete: false });
  assert.ok(partial.works.every(work => work.usage.total === null));
});

test('確認済みの旧予約は観測用に再投影しても失わない', () => {
  const entry: Job = job('legacy');
  entry.editCoverage = 'complete';
  for (let i = 0; i < 3; i++) {
    assert.equal(observeWorkRecords(batch(entry)).usage.total?.total, 17);
    entry.ledger = present(projectLedger(entry.ledger));
    assert.doesNotMatch(JSON.stringify(entry.ledger), /private-agent|private.file/);
  }
  present(entry.ledger).attempts = [];
  entry.attempts = [];
  assert.equal(observeWorkRecords(batch(entry)).usage.total, null);
});

test('成果物だけの親試行や空台帳で編集予約の網羅を裏付けない', () => {
  const entry = structuredClone(job('no-edits'));
  entry.ledger.editBase = 'a'.repeat(40);
  entry.ledger.attempts[0].writes = [];
  entry.editCoverage = 'complete';
  assert.equal(observeWorkRecords(batch(entry)).usage.total, null);
  entry.ledger.attempts = [];
  entry.attempts = [];
  assert.equal(observeWorkRecords(batch(entry)).usage.total, null);
  entry.editCoverage = 'unchanged';
  assert.equal(observeWorkRecords(batch(entry)).usage.total?.total, 0);
});

test('selected ledger projection and CLI preserve v1 keys, evidence, and private fields stay local', t => {
  const entry = job('private-job');
  Object.assign(entry.ledger.attempts[0], { notes: 'private-note' });
  const dir = ledgerDirectory(t, 'observation-');
  assert.equal(projectLedger(readLedger(dir)), null);
  writeFileSync(join(dir, 'work.json'), 'null');
  assert.throws(() => readLedger(dir), /invalid ledger/);
  rmSync(join(dir, 'work.json'));
  updateLedger(dir, () => entry.ledger);
  const work = projectLedger(readLedger(dir));
  assert.doesNotMatch(JSON.stringify(work), /private-agent|private-note|private\/file|dependsOn|budget/);
  const original = { schemaVersion: 1, scopeId: batch().scopeId, period: { start, end },
    records: [directRecord(entry)], inventoryComplete: true };
  const standard = runObservation(original);
  const projected = runObservation(batch({ ...entry, ledger: work }, entry), ['--from-work']);
  assert.equal(standard.status, 0, standard.stderr);
  assert.equal(projected.status, 0, projected.stderr);
  assert.doesNotMatch(projected.stdout, /private|dependsOn|writes|budget/);
  const parsed = parseReport(projected.stdout);
  assert.ok(ledgerRecord(parsed));
  const { intake, ...report } = parsed;
  assert.deepEqual(intake, { ledgers: 1, issues: [] });
  assert.deepEqual(report, parseReport(standard.stdout));
  assert.equal(field(report, 'usage', 'total', 'total'), 17);
  assert.equal(field(report, 'trends', 'cohorts', 0, 'byParent', 'gpt-6.3-astra/high/standard', 'acceptedLifetimeTokens', 'median'), 17);
  assert.equal(report.comparison, null);
  assert.equal(report.candidate, null);
  const { window: scheduled, ...explicit } = batch(entry);
  assert.deepEqual(observeWorkRecords({ ...explicit, period: { start, end } }), parsed);
});

test('failed, stopped, unaccepted, missing usage and inaccessible ledgers are independent', () => {
  const jobs = (['failed', 'stopped', 'unaccepted'] as const).map((outcome, i) => {
    const entry = job(outcome, i + 1);
    delete entry.acceptedAt;
    if (outcome !== 'unaccepted') entry.ledger.attempts[0].state = outcome;
    entry.outcomeHistory = [{ at: start + 115, outcome }, { at: end, outcome: 'unknown' }];
    return entry;
  });
  const old = job('old');
  const legacy = { project, workId: old.workId, ledger: old.ledger };
  const missing = { project, workId: 'inaccessible', ledger: projectLedger(null) };
  const input = batch(...jobs, missing, legacy, missing);
  const report = observeWorkRecords(input);
  assert.deepEqual(report, observeWorkRecords(batch(...input.jobs.toReversed())));
  assert.deepEqual(report.trends.cohorts.find(c => c.category === 'product')?.outcomes,
    { failed: 1, stopped: 1, unaccepted: 1 });
  assert.equal(report.stages.parent.failed, 1);
  assert.equal(report.stages.parent.stopped, 1);
  assert.equal(report.usage.observed?.total, 6);
  assert.equal(report.usage.total, null);
  assert.equal(report.groups.unknown.byOutcome.unknown.works, 1);
  assert.equal(report.trends.inventoryComplete, false);
  assert.equal(report.works.length, 4);
  assert.deepEqual(report.intake.issues.map(i => i.reason), ['ledger-unavailable', 'usage-source-unavailable']);
  assert.equal(report.intake.issues[1].reason, 'usage-source-unavailable');
  assert.equal(report.intake.issues[1].trial, present(report.works.find(w => !w.category)).trials[0].key);
  const restored = observeWorkRecords(batch(job(missing.workId)));
  assert.equal(report.intake.issues[0].work, restored.works[0].key);
  assert.equal(restored.key, report.key);
  assert.equal(observeWorkRecords(batch(missing)).usage.total, null);
  assert.equal(observeWorkRecords(batch()).usage.total?.total, 0);
});

test('inclusive parent and repeated events use the same origin across projects and categories', () => {
  const item = job('parent');
  const parent = item.attempts[0];
  parent.usage.scope = 'inclusive';
  reserve(item.ledger, { id: 'child', role: 'worker', agent: 'other' }, start + 20);
  settle(item.ledger, 'child', 'failed', start + 100);
  const child = { ...structuredClone(parent), id: 'child', parent: 'trial', model: 'gpt-6.2-sol' };
  child.usage.scope = 'exclusive';
  const rows = present(child.usage.rows);
  rows.push(structuredClone(rows[0]));
  item.attempts.push(child);
  const overhead = job('tooling', 7);
  overhead.category = 'harness';
  const report = observeWorkRecords(batch(item, overhead));
  assert.equal(report.groups.product.byOutcome.accepted.periodUsage.observed?.total, 17);
  assert.equal(report.groups.harness.byOutcome.accepted.periodUsage.total?.total, 7);
  assert.equal(report.usage.observed?.total, 24);
  assert.equal(report.usage.total, null);
  assert.ok(report.usage.reasons.includes('non_exclusive'));
  assert.equal(report.stages.worker.failed, 1);
  const trials = present(report.works.find(w => w.category === 'product')).trials;
  assert.equal(present(trials.find(t => t.role === 'worker')).parent, present(trials.find(t => t.role === 'parent')).key);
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
  assert.equal(weekly.usage.total?.total, 20);
  assert.notEqual(weekly.key, daily.key);
  const tomorrow = observeWorkRecords({ ...data, window: { ...window, endDate: '2026-12-17' } });
  assert.equal(tomorrow.usage.total?.total, 2);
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
    Object.assign(entry.ledger.attempts[0], { targetId: legacy });
    assert.equal(present(projectLedger(entry.ledger)).attempts[0].targetId, undefined);
    const report = observeWorkRecords(batch(entry));
    assert.equal(report.usage.total?.total, 17);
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
  assert.equal(after.usage.total?.total, 7);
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
    period: { start, end }, comparison, records: jobs.map(directRecord) });
  assert.equal(report.comparison?.matched, 2);
  assert.ok(report.candidate?.key);
  assert.deepEqual(report.candidate, original.candidate);
  assert.deepEqual(report.trends.cohorts, []);
  const { inventoryComplete, ...plan } = comparison;
  for (const [periodComplete, registration, eligible] of [
    [true, {}, true], [false, {}, false],
    [true, { inventoryComplete: false }, false], [false, { inventoryComplete: true }, true],
  ] as const) {
    const input = { ...data, inventoryComplete: periodComplete, comparison: { ...plan, ...registration } };
    const result = observeWorkRecords(input);
    assert.equal(result.candidate?.key ?? null, eligible ? report.candidate.key : null);
    assert.equal(result.usage.total?.total ?? null, periodComplete ? 68 : null);
    const unrelated = { ...job('other'), editCoverage: 'missing' };
    const independent = observeWorkRecords({ ...input, jobs: [...jobs, unrelated] });
    assert.equal(independent.usage.total, null);
    assert.deepEqual(independent.comparison, result.comparison);
    assert.deepEqual(independent.candidate, result.candidate);
    const missingEdit = observeWorkRecords({ ...input, jobs: [{ ...jobs[0], editCoverage: 'missing' }, ...jobs.slice(1)] });
    assert.equal(missingEdit.candidate, null);
    assert.equal(missingEdit.comparison?.overall?.reduction, null);
  }
  const outside = { ...job('future', 5, end), editCoverage: 'missing' };
  assert.deepEqual(observeWorkRecords({ ...data, jobs: [...jobs, outside] }).comparison, report.comparison);
  const partial = observeWorkRecords({ ...data, jobs: [...jobs, { project, workId: 'missing', ledger: null }] });
  assert.equal(partial.candidate, null);
  assert.equal(partial.comparison?.overall?.reduction, null);
});

test('バッチ・仕事要素の null と undefined、定時窓の null は TypeError にし、台帳の欠測と区別する', () => {
  const current = job('current');
  for (const input of [null, undefined, batch(null), batch(undefined), { ...batch(current), window: null }]) {
    assert.throws(() => observeWorkRecords(input), TypeError);
  }
  const report = observeWorkRecords(batch(current, { project, workId: 'missing', ledger: null }));
  assert.deepEqual(report.period, { start, end });
  assert.equal(report.intake.ledgers, 1);
  assert.deepEqual(report.intake.issues.map(issue => issue.reason), ['ledger-unavailable']);
  assert.equal(report.usage.observed?.total, 17);
  assert.equal(report.usage.total, null);
});

test('仕事投影は期間指定と台帳の帰属・追加入力を照合する', () => {
  const current = job('private-job');
  assert.equal(observeWorkRecords(batch(current)).usage.observed?.total, 17);
  const cases: [string, unknown, RegExp][] = [
    ['週次の締め曜日', { ...batch(), window: { kind: 'weekly', endDate: '2026-12-17' } }, /invalid closing date/],
    ['暦日にない日付', { ...batch(), window: { kind: 'daily', endDate: '2026-02-30' } }, /invalid closing date/],
    ['期間の二重指定', { ...batch(), period: { start, end } }, /invalid work batch/],
    ['直接入力と仕事の混在', { ...batch(), records: [] }, /invalid work batch/],
    ['台帳が別の仕事', batch({ ...current, workId: 'other' }), /invalid work supplement/],
    ['試行が台帳にない', batch({ ...current, attempts: [{ id: 'missing' }] }), /unmatched measurement trial/],
    ['未取得の台帳への補足', batch({ ...current, ledger: null }), /unbound measurement/],
    ['同じ台帳の取得状態が矛盾', batch(current, { project, workId: current.workId, ledger: null }), /inconsistent ledger availability/],
    ['比較名の分類が不明', batch({ ...current, arm: 'A63High' }), /invalid observation classification/],
    ['補足が二重', batch({ ...current, measurement: {} }), /invalid work supplement/],
  ];
  for (const [label, input, reason] of cases) {
    assert.throws(() => observeWorkRecords(input), reason, label);
  }
});

test('観測 CLI は不正入力を固定メッセージで拒否し、入力原文を出力しない', () => {
  const current = job('private-job');
  const valid = JSON.stringify(batch(current));
  const padded = valid.padEnd(2 * 1024 * 1024);
  assert.equal(runObservation(padded, ['--from-work']).status, 0);
  const cases: [string, unknown, string[]][] = [
    ['帰属違い', batch({ ...current, workId: 'other' }), ['--from-work']],
    ['UTF-8 不正', Buffer.from([0xff]), ['--from-work']],
    ['サイズ超過', padded + ' ', ['--from-work']],
    ['位置引数', batch(current), ['--from-work', 'private-path']],
    ['直接入力と仕事の混在', { ...batch(current), period: { start, end }, records: [] }, []]
  ];
  for (const [label, input, args] of cases) {
    const result = runObservation(input, args);
    assert.equal(result.status, 2, label);
    assert.equal(result.stdout, '', label);
    assert.equal(result.stderr.trim(), 'Invalid team observation input. See docs/team-observation.md.', label);
  }
});

test('documented projection hides malformed ledger contents and feeds normal records to the CLI', t => {
  const doc = readFileSync(new URL('../docs/team-observation.md', import.meta.url), 'utf8');
  const example = present(doc.match(/@'\r?\n([\s\S]*?)\r?\n'@ \| node --input-type=module - /))[1];
  const dir = ledgerDirectory(t, 'work-example-');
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
  assert.equal(field(parseReport(runObservation(ok.stdout, ['--from-work']).stdout), 'usage', 'observed', 'total'), 120);
  writeFileSync(join(dir, 'work.json'), 'PRIVATE-BROKEN-LEDGER');
  const bad = project();
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.equal(bad.stderr.trim(), 'Unable to prepare team observation.');
});
