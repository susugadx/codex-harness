import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../scripts/lib/target.mjs';
import { newWork } from '../scripts/lib/work.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { observeWorkRecords, projectLedger, reprojectFourSource } from '../scripts/lib/work-observation.mjs';
import { projectWorkBatch } from '../scripts/lib/work-evidence.mjs';

const project = sha256('project'), targetId = sha256('target');
const batch = { schemaVersion: 1, scopeId: sha256('scope'), inventoryComplete: true, period: { start: 10, end: 60 } };
const oldRoles = ['harness-qa', 'harness-reviewer'];
const cli = fileURLToPath(new URL('../scripts/observe-team.mjs', import.meta.url));

function job(workId, marker = {}, start = 10) {
  return {
    project, workId, inventoryComplete: true, category: 'harness', difficulty: 'shared-contract',
    ledger: { workId, ...marker, start, privateNote: 'private-note', attempts: [
      { id: 'lead', role: 'parent', kind: 'initial', state: 'completed', started: start, ended: start + 20, targetId }
    ] },
    acceptedAt: start + 21, acceptedTarget: targetId,
    attempts: [{ id: 'lead', verified: true, model: 'gpt-6.2-sol', effort: 'high', speed: 'standard',
      modelEvidence: sha256(workId), usage: { scope: 'exclusive', source: 'codex-turn', mode: 'events', complete: true,
        rows: [{ id: sha256('event-' + workId), at: start + 1, counts: { input: 12, output: 3 } }] } }],
  };
}

function direct({ project, ledger, workId, ...measurement }) {
  return { project, work: ledger, measurement };
}

function read(jobs, fromWork = true) {
  const input = fromWork ? { ...batch, jobs } : { ...batch, records: jobs.map(direct) };
  return spawnSync(process.execPath, [cli, ...(fromWork ? ['--from-work'] : [])],
    { input: JSON.stringify(input), encoding: 'utf8' });
}

test('両CLIと親の投影は明示方式を保持し、役の欠落から方式を判定しない', () => {
  for (const marker of [{}, { reviewMode: 'four-source' }, { reviewMode: 'two-source' }]) {
    const entry = job('same', marker);
    const projected = projectLedger(entry.ledger);
    assert.equal(Object.hasOwn(projected, 'reviewMode'), Object.hasOwn(marker, 'reviewMode'));
    assert.equal(projected.reviewMode, marker.reviewMode);
    assert.doesNotMatch(JSON.stringify(projected), /private-note/);
    const standard = read([entry], false);
    const jobs = read([entry, { ...entry, ledger: projected }]);
    assert.equal(standard.status, 0, standard.stderr);
    assert.equal(jobs.status, 0, jobs.stderr);
    assert.doesNotMatch(jobs.stdout, /private-note/);
    const { intake, ...report } = JSON.parse(jobs.stdout);
    assert.deepEqual(report, JSON.parse(standard.stdout));
    assert.equal(intake.ledgers, 1);
    assert.equal(report.works[0].reviewMode, marker.reviewMode ?? 'four-source');
    assert.equal(report.usage.total.total, 15);
    assert.equal(report.works[0].trials.length, 1);
    for (const stages of [report.works[0].stages, report.stages]) {
      for (const role of oldRoles) assert.equal(Object.hasOwn(stages, role), marker.reviewMode !== 'two-source');
      for (const role of ['local-review', 'cloud-review']) assert.equal(stages[role].starts, 0);
    }
  }
});

test('方式の不正、同じ仕事の方式違い、対象外の役の試行は両入口で拒否する', () => {
  const current = job('same', { reviewMode: 'two-source' });
  const old = job('same');
  const inputs = [[current, old], [old, job('same', { reviewMode: 'four-source' })],
    [job('bad', { reviewMode: 'private-note' })], [job('null', { reviewMode: null })]];
  for (const role of oldRoles) {
    const entry = structuredClone(current);
    entry.ledger.attempts[0].role = role;
    inputs.push([entry]);
  }
  for (const jobs of inputs) {
    assert.throws(() => observeWorkRecords({ ...batch, jobs }));
    assert.throws(() => observeTeam({ ...batch, records: jobs.map(direct) }));
  }
  for (const fromWork of [false, true]) {
    const bad = read(inputs[2], fromWork);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, '');
    assert.doesNotMatch(bad.stderr, /private-note/);
  }
  const changed = newWork('same', { reviewMode: 'two-source' }, 10);
  changed.reviewMode = 'four-source';
  assert.throws(() => projectLedger(changed));
  assert.throws(() => observeTeam({ ...batch, records: [{ project, work: changed }] }));
});

test('方式が混在しても対象期間の4経路だけが担当の実績を持ち、日常の傾向を混ぜない', () => {
  const old = job('old');
  old.ledger.attempts.push({ id: 'check', role: 'harness-qa', started: 20, ended: 30, state: 'failed', targetId });
  const current = job('current', { reviewMode: 'two-source' });
  const report = observeWorkRecords({ ...batch, jobs: [current, old] });
  assert.equal(report.stages['harness-qa'].failed, 1);
  const active = report.works.find(w => w.reviewMode === 'two-source');
  assert.equal(Object.hasOwn(active.stages, 'harness-qa'), false);
  assert.deepEqual(report.trends.cohorts.map(c => [c.reviewMode, c.outcomes.accepted]),
    [['four-source', 1], ['two-source', 1]]);
  const outside = job('future', {}, 80);
  for (const jobs of [[], [outside]]) {
    const empty = observeWorkRecords({ ...batch, jobs });
    assert.equal(empty.works.length, 0);
    assert.equal(empty.stages['harness-qa'].starts, 0);
  }
  const currentOnly = observeWorkRecords({ ...batch, jobs: [current, outside] });
  assert.equal(Object.hasOwn(currentOnly.stages, 'harness-qa'), false);
  // 旧仕事は期間開始の瞬間に失敗した試行だけが該当する。
  const boundary = { project, workId: 'past', ledger: { workId: 'past', start: 5, attempts: [
    { id: 'check', role: 'harness-qa', started: 5, ended: 10, state: 'failed', targetId }
  ] } };
  const atStart = observeWorkRecords({ ...batch, jobs: [current, boundary] });
  assert.equal(atStart.stages['harness-qa'].failed, 1);
  assert.equal(atStart.stages['harness-qa'].starts, 0);
  boundary.ledger.attempts[0].ended = 9;
  assert.equal(Object.hasOwn(observeWorkRecords({ ...batch, jobs: [current, boundary] }).stages, 'harness-qa'), false);
  const missing = observeWorkRecords({ ...batch, jobs: [current, { project, workId: 'missing', ledger: null }] });
  assert.equal(missing.works.length, 1);
  assert.equal(missing.intake.issues.at(-1).reason, 'ledger-unavailable');
  assert.equal(missing.usage.total, null);
  assert.equal(Object.hasOwn(missing.stages, 'harness-qa'), false);
});

test('投影前の照合で再開時の方式変更を拒み、E1はローカルの実測だけを残す', () => {
  const entry = job('sample', { reviewMode: 'two-source' });
  const version = { version: 1, targetId, regular: { targetId, started: 13, ended: 18 },
    local: { session: 'private-session', turn: 'private-turn', targetId, model: 'gpt-6.2-sol',
      effort: 'high', started: 20, ended: 25, exit: 0 } };
  const metrics = { versions: 1, checks: [{ version: 1, nodeSeconds: 0.005 }], roles: { local1: { seconds: 0.005 } } };
  function projectOne(current, previousLedger, extra = {}) {
    return projectWorkBatch(batch, [{ job: current, checked: { verified: true, project, workId: 'sample',
      previousLedger, versions: [version], metrics, ...extra } }]);
  }
  const { input, snapshots: [snapshot] } = projectOne(entry, projectLedger(entry.ledger));
  assert.equal(input.jobs[0].ledger.reviewMode, 'two-source');
  assert.equal(snapshot.reviewMode, 'two-source');
  assert.deepEqual(snapshot.turns.map(t => [t.role, t.seconds]), [['local-review', 0.005]]);
  assert.equal(snapshot.checks[0].localOverlap, null);
  assert.equal(snapshot.inspections, null);
  assert.equal(snapshot.review.observed, null);
  assert.doesNotMatch(JSON.stringify({ input, snapshot }), /private-|harness-qa|harness-reviewer/);
  const report = observeWorkRecords(input);
  assert.equal(report.usage.total, null);
  assert.equal(report.stages['local-review'].starts, 1);
  // 原本のない旧4経路の概要を2経路の所見ゼロに置き換えない。
  const legacy = { targetId, decision: { findingSummary: { total: 0 } } };
  assert.throws(() => projectOne(entry, undefined, { reviews: [legacy] }));
  const modes = [entry, job('sample'), job('sample', { reviewMode: 'four-source' })];
  for (const current of modes) {
    for (const previous of modes) {
      if (previous === current) assert.doesNotThrow(() => projectOne(current, previous.ledger));
      else assert.throws(() => projectOne(current, previous.ledger));
    }
  }
  for (const key of ['qa', 'review']) {
    assert.throws(() => projectOne(entry, undefined, { versions: [{ ...version, [key]: { ...version.local, turn: 'other' } }] }));
    assert.throws(() => projectOne(entry, undefined, { metrics: { ...metrics,
      roles: { ...metrics.roles, [key + '1']: { seconds: 0 } } } }));
  }
});

test('台帳の写しをまとめる前にすべての方式を照合し、順序で矛盾を隠さない', () => {
  const workId = 'saved';
  const valid = newWork(workId, { reviewMode: 'two-source' }, 10);
  const changed = newWork(workId, { reviewMode: 'four-source' }, 10);
  changed.reviewMode = 'two-source';
  const unmarked = { workId, start: 10, attempts: [] };
  const invalid = { ...unmarked, reviewMode: undefined };
  const select = (ledger, previousLedger) => ({
    job: { project, workId, ledger }, checked: { project, workId, previousLedger, verified: true }
  });
  for (const [normal, altered] of [[valid, changed], [unmarked, invalid]]) {
    for (const row of [x => select(x, normal), x => select(normal, x)]) {
      const first = row(normal), other = row(altered);
      assert.deepEqual(JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(other)));
      assert.throws(() => projectWorkBatch(batch, [first, other]));
      assert.throws(() => projectWorkBatch(batch, [other, first]));
      const retry = projectWorkBatch(batch, [first, structuredClone(first)]);
      assert.equal(retry.snapshots.length, 1);
      assert.equal(retry.snapshots[0].reviewMode, normal.reviewMode ?? 'four-source');
    }
  }
});

test('旧版が方式を落とした投影は、同時点の明示4経路の元台帳から照合し直せる', () => {
  const workId = 'previous';
  const original = newWork(workId, { reviewMode: 'four-source' }, 10);
  const saved = { workId, start: 10, attempts: [] };
  const unchanged = structuredClone(saved);
  const partial = { input: { work: original, targetId }, localFindingCount: 1 };
  const select = (ledger, reviews = [partial]) => projectWorkBatch(batch, [{ job: { project, workId, ledger },
    checked: { project, workId, verified: true, previousLedger: ledger, reviews } }]);
  assert.throws(() => select(saved));
  const restored = reprojectFourSource(saved, original);
  assert.deepEqual(restored, { ...saved, reviewMode: 'four-source' });
  const { snapshots: [snapshot] } = select(restored);
  assert.equal(snapshot.review.last.observed.local, 1);
  assert.equal(snapshot.review.last.observed.roles, null);
  assert.deepEqual(saved, unchanged);
  const { reviewMode, ...unmarked } = original;
  for (const invalid of [null, saved, restored, unmarked, newWork(workId, { reviewMode: 'two-source' }, 10),
    newWork('another', { reviewMode: 'four-source' }, 10), { ...original, start: 11 }]) {
    assert.throws(() => reprojectFourSource(saved, invalid));
  }
  for (const other of [null, original, unmarked, restored, { ...saved, extra: 'unrelated' },
    { ...saved, attempts: job(workId).ledger.attempts }]) {
    assert.throws(() => reprojectFourSource(other, original));
  }
  const { attempts } = job(workId).ledger;
  const archived = { ...saved, attempts };
  const source = { ...original, attempts: attempts.map(a => ({ ...a, agent: 'private-note' })) };
  const ledger = reprojectFourSource(archived, source);
  assert.deepEqual(ledger, { ...archived, reviewMode: 'four-source' });
  assert.equal(read([{ ...job(workId), ledger }]).status, 0);
  // 検査入力は試行追加前の写し。現在の台帳で過去の写しを補うことはできない。
  assert.throws(() => reprojectFourSource(saved, source));
  for (const wrap of [
    work => ({ ...partial, input: { work, targetId } }),
    work => ({ work, targetId, localFindingCount: 1 })
  ]) {
    const past = wrap(saved);
    const copy = wrap(reprojectFourSource((past.input ?? past).work, original));
    assert.throws(() => select(ledger, [past]));
    assert.throws(() => select(ledger, [copy, past]));
    assert.deepEqual(select(ledger, [copy, structuredClone(copy)]).snapshots[0].review, snapshot.review);
    assert.deepEqual((past.input ?? past).work, unchanged);
  }
  const wrong = { ...attempts[0], targetId: 'bad' };
  assert.throws(() => reprojectFourSource({ ...saved, attempts: [wrong] }, { ...original, attempts: [wrong] }));
});

test('部分取得の仕事IDは帰属を照合し、台帳の写しでは方式の有無も照合する', () => {
  const workId = 'partial';
  for (const marker of [{}, { reviewMode: 'four-source' }]) {
    const entry = job(workId, marker);
    const read = work => {
      const partial = { input: { work, targetId }, localFindingCount: 1 };
      return projectWorkBatch(batch, [{ job: entry, checked: { project, workId, verified: true,
        reviews: [partial, structuredClone(partial)] } }]).snapshots[0].review;
    };
    for (const work of [{ workId }, { workId, ...marker }, entry.ledger]) {
      const { last, observed } = read(work);
      assert.equal(last.format, 'legacy');
      assert.equal(last.observed.local, 1);
      assert.equal(last.observed.roles, null);
      assert.equal(observed, null);
    }
    const other = Object.hasOwn(marker, 'reviewMode') ? {} : { reviewMode: 'four-source' };
    assert.throws(() => read({ workId: 'unrelated' }));
    assert.throws(() => read({ workId, reviewMode: 'two-source' }));
    assert.throws(() => read(job(workId, other).ledger));
    const altered = newWork(workId, { reviewMode: 'two-source' }, 10);
    for (const key of Object.keys(altered)) if (key !== 'workId') delete altered[key];
    assert.throws(() => read(altered));
  }
});

test('期間が未確認なら確定合計を保留し、旧担当の観測小計と確認済み仕事の実測を残す', () => {
  const old = job('old');
  old.ledger.attempts.push({ id: 'check', role: 'harness-qa', started: 14, ended: 20, state: 'completed', targetId });
  old.attempts.push({ id: 'check', activeMs: 5, waitingMs: 1 });
  const now = job('current', { reviewMode: 'two-source' });
  const local = { targetId, session: 'private-session', turn: 'private-turn', effort: 'high',
    model: 'gpt-6.2-sol', started: 12, exit: 0 };
  const select = (job, versions = []) => ({ job, checked: { project, workId: job.workId, verified: true, versions } });
  const observe = turn => observeWorkRecords(projectWorkBatch(batch,
    [select(old), select(now, [{ targetId, local: turn }])]).input);
  const complete = observe({ ...local, ended: 25 });
  assert.equal(complete.stages['harness-qa'].elapsedInPeriodMs, 6);
  const partial = observe(local);
  const qa = partial.stages['harness-qa'];
  assert.equal(qa.elapsedInPeriodMs, null);
  assert.equal(qa.elapsedObservedMs, 6);
  assert.equal(qa.starts, 1);
  const confirmed = partial.works.find(w => w.reviewMode === 'four-source');
  assert.equal(confirmed.stages['harness-qa'].activeMs, 5);
  assert.equal(confirmed.stages['harness-qa'].waitingMs, 1);
  assert.equal(Object.hasOwn(partial.works.find(w => w.reviewMode === 'two-source').stages, 'harness-qa'), false);
});

test('部分取得でもレビューの保存入力・結果が台帳と別方式なら計上しない', () => {
  const workId = 'saved';
  const entry = job(workId);
  const local = { input: { work: { workId }, targetId }, localFindingCount: 0 };
  const select = (...reviews) => ({ job: entry, checked: { project, workId, verified: true, reviews } });
  const read = record => projectWorkBatch(batch, [select(record)]).snapshots[0].review;
  assert.equal(read(local).last.observed.local, 0);
  for (const reviewMode of ['two-source', 'four-source', null, 'unknown']) {
    const other = structuredClone(local);
    other.input.work.reviewMode = reviewMode;
    assert.throws(() => read(other));
    const mixed = { ...local, decision: { findingSummary: { reviewMode, total: 0 } } };
    assert.throws(() => read(mixed));
  }
  const hidden = structuredClone(local);
  Object.defineProperty(hidden.input.work, 'reviewMode', { value: 'two-source' });
  for (const selected of [[select(local), select(hidden)], [select(hidden), select(local)]])
    assert.throws(() => projectWorkBatch(batch, selected));
});

test('方式が列挙されない同一仕事の写しも現在と再開時の両方で直接照合する', () => {
  const workId = 'mode-copy';
  const plain = { workId, start: 10, attempts: [] };
  const hidden = mode => Object.defineProperty({ ...plain }, 'reviewMode', { value: mode });
  const select = (ledger, previousLedger) => ({
    job: { project, workId, ledger }, checked: { project, workId, previousLedger, verified: true }
  });
  for (const [a, b] of [[plain, hidden('two-source')], [hidden('four-source'), plain],
    [hidden('two-source'), hidden('four-source')]]) {
    for (const [first, second] of [[a, b], [b, a]]) {
      assert.equal(JSON.stringify(first), JSON.stringify(second));
      assert.throws(() => projectWorkBatch(batch, [select(first), select(second)]));
      assert.throws(() => projectWorkBatch(batch, [select(first, first), select(first, second)]));
    }
  }
  const valid = select(hidden('two-source'), hidden('two-source'));
  const retry = projectWorkBatch(batch, [valid, select(hidden('two-source'), hidden('two-source'))]);
  assert.equal(retry.snapshots.length, 1);
  assert.equal(retry.snapshots[0].reviewMode, 'two-source');
});

test('すべての写しを検証し、保存時に消える試行の役や時刻が違えばまとめない', () => {
  const workId = 'copies';
  function select(role, ended = 40) {
    const attempt = { id: 'trial', kind: 'initial', state: 'completed', started: 15, targetId };
    Object.defineProperties(attempt, { role: { value: role }, ended: { value: ended } });
    const ledger = { workId, reviewMode: 'two-source', start: 10, attempts: [attempt] };
    return { job: { workId, project, ledger }, checked: { project, workId, verified: true } };
  }
  const first = select('parent');
  for (const other of [select('harness-qa'), select('harness-reviewer'), select('worker'), select('parent', 35)]) {
    assert.equal(JSON.stringify(first), JSON.stringify(other));
    assert.throws(() => projectWorkBatch(batch, [first, other]));
    assert.throws(() => projectWorkBatch(batch, [other, first]));
  }
  const result = projectWorkBatch(batch, [first, select('parent')]);
  assert.deepEqual(result, projectWorkBatch(batch, [first]));
  assert.equal(result.input.jobs[0].ledger.attempts[0].role, 'parent');
  assert.equal(observeWorkRecords(result.input).stages.parent.elapsedInPeriodMs, 25);
});

function comparisonJob(match, arm) {
  const row = job(match + arm, { reviewMode: 'two-source' });
  row.attempts[0].effort = arm === 'A' ? 'xhigh' : 'high';
  return { ...row, match: sha256(match), arm, interventions: 0, transcriptions: 0,
    quality: { requiredChecks: 'passed', followupMs: 1000, regressions: 0, reopened: 0, incorrectDecisions: 0,
      severity: 'none', unresolvedMajor: false } };
}

const twoPairs = () => ['pair1', 'pair2'].flatMap(match => ['A', 'B'].map(arm => comparisonJob(match, arm)));
const compare = jobs => observeWorkRecords({ ...batch, jobs,
  comparison: { base: 'A', candidate: 'B', minPairs: 2, followupMs: 1000 } });

test('実行条件が欠けても方式不一致を残し、比較不能な対を二重に数えない', () => {
  const jobs = twoPairs();
  delete jobs[0].attempts[0].speed;
  jobs[1].quality.regressions = 1;
  const same = compare(jobs);
  assert.equal(same.comparison.settingsMismatch, 0);
  assert.equal(same.comparison.unmatched, 2);
  jobs[0].ledger.reviewMode = 'four-source';
  for (const ordered of [jobs, jobs.toReversed()]) {
    const { comparison, candidate } = compare(ordered);
    assert.equal(comparison.settingsMismatch, 1);
    assert.equal(comparison.overallReason, 'insufficient-matched-coverage');
    assert.equal(comparison.unmatched, 2);
    assert.equal(comparison.matched, 1);
    assert.equal(comparison.regressionsPresent, true);
    assert.equal(candidate, null);
  }
});

test('同じモデル構成でも方式が違えば比較・改善候補を保留し、観測した悪化を残す', () => {
  const jobs = twoPairs();
  jobs[1].quality.regressions = 1;
  const control = compare(jobs);
  assert.equal(control.comparison.matched, 2);
  assert.equal(control.comparison.quality, 'worsened');
  assert.ok(control.candidate?.key);
  jobs[0].ledger.reviewMode = 'four-source';
  const changed = compare(jobs);
  assert.equal(changed.comparison.settingsMismatch, 1);
  assert.equal(changed.comparison.regressionsPresent, true);
  assert.deepEqual(changed.comparison.adverseEvidence, control.comparison.adverseEvidence);
  assert.equal(changed.candidate, null);
  jobs[1].ledger.reviewMode = 'four-source';
  const mixed = compare(jobs);
  assert.equal(mixed.comparison.overallReason, 'different-review-modes');
  assert.equal(mixed.comparison.regressionsPresent, true);
  assert.equal(mixed.candidate, null);
});
