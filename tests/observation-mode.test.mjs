import test from 'node:test';
import assert from 'node:assert/strict';
import { directRecord, runObservation } from './helpers/observation-cli.mjs';
import { batch, job, project, targetId } from './helpers/observation-work-fixture.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { externalReviews } from './helpers/review-input.mjs';
import { finish, newWork, reserve, settle } from '../scripts/lib/work.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { observeWorkRecords, projectLedger, reprojectFourSource } from '../scripts/lib/work-observation.mjs';
import { projectWorkBatch } from '../scripts/lib/work-evidence.mjs';

const oldRoles = ['harness-qa', 'harness-reviewer'];

function read(jobs, fromWork = true) {
  const input = fromWork ? { ...batch, jobs } : { ...batch, records: jobs.map(directRecord) };
  return runObservation(input, fromWork ? ['--from-work'] : []);
}

test('期間と仕事の網羅を両入口で区別し、受入までの欠測を期間の確認で補わない', () => {
  const flags = [{}, { inventoryComplete: false }, { inventoryComplete: true }];
  for (const period of flags) for (const work of flags) {
    const { inventoryComplete, ...legacy } = job('history');
    const entry = { ...legacy, ...work };
    const header = { schemaVersion: 1, scopeId: batch.scopeId, period: batch.period, ...period };
    const { intake, ...report } = observeWorkRecords({ ...header, jobs: [entry] });
    assert.deepEqual(report, observeTeam({ ...header, records: [directRecord(entry)] }));
    const [row] = report.works;
    assert.equal(report.usage.total?.total ?? null, period.inventoryComplete ? 15 : null);
    assert.equal(row.usage.total?.total ?? null, period.inventoryComplete || work.inventoryComplete ? 15 : null);
    assert.equal(row.acceptedLifetimeUsage.total?.total ?? null, work.inventoryComplete ? 15 : null);
    assert.equal(row.localReview.inventoryComplete, work.inventoryComplete === true);
    assert.equal(row.acceptedLifetimeUsage.observed.total, 15);
  }
});

test('旧 records の不明な仕事欄でも同じバッチの実測を残し、投影する申告では誤型を拒否する', () => {
  const legacy = job('legacy');
  delete legacy.inventoryComplete;
  const current = job('current', { reviewMode: 'two-source' });
  const control = read([legacy, current], false);
  assert.equal(control.status, 0, control.stderr);
  const report = JSON.parse(control.stdout);
  assert.equal(report.usage.total.total, 30);
  assert.equal(report.works.find(w => w.reviewMode === 'four-source').acceptedLifetimeUsage.total, null);
  assert.equal(report.works.find(w => w.reviewMode === 'two-source').acceptedLifetimeUsage.total.total, 15);
  for (const inventoryComplete of [null, 'true', 'false', 1]) {
    const entry = { ...legacy, inventoryComplete };
    const saved = read([entry, current], false);
    assert.equal(saved.status, 0, saved.stderr);
    assert.deepEqual(JSON.parse(saved.stdout), report);
    const result = read([entry, current]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), 'Invalid team observation input. See docs/team-observation.md.');
  }
});

test('窓欠測や台帳不在で確認を保留する前に元の網羅欄を検査する', () => {
  const entry = job('incomplete');
  const local = { targetId, session: 'saved', turn: 'first', model: 'gpt-6.2-sol', effort: 'high', started: 12, exit: 0 };
  const checked = { project, workId: entry.workId, verified: true, versions: [{ targetId, local }] };
  const plan = { base: 'A', candidate: 'B', minPairs: 2, followupMs: 1 };
  const projectInput = (header, row) => projectWorkBatch(header, [{ job: row, checked }]).input;
  const header = { ...batch, comparison: { ...plan, inventoryComplete: true } };
  const partial = projectInput(header, entry);
  assert.deepEqual([partial.inventoryComplete, partial.comparison.inventoryComplete,
    partial.jobs[0].inventoryComplete], [false, false, false]);
  const missing = { project, workId: 'missing', ledger: null };
  for (const inventoryComplete of [null, 'false', 1]) {
    assert.throws(() => projectInput(header, { ...entry, inventoryComplete }));
    for (const invalid of [{ ...header, inventoryComplete }, { ...header, comparison: { ...plan, inventoryComplete } }]) {
      assert.throws(() => projectInput(invalid, entry));
      assert.throws(() => observeWorkRecords({ ...invalid, jobs: [missing] }));
      assert.throws(() => observeTeam({ ...invalid, records: [] }));
    }
  }
});

test('旧記録の試行種別と利用量の被覆を網羅欄から推定しない', () => {
  const entry = job('legacy');
  const trial = entry.ledger.attempts[0];
  for (const kind of [undefined, null, 'initial', 'fix', 'infra-retry']) {
    trial.kind = kind;
    const { intake, ...report } = observeWorkRecords({ ...batch, jobs: [entry] });
    assert.deepEqual(report, observeTeam({ ...batch, records: [directRecord(entry)] }));
    assert.equal(report.works[0].trials[0].kind, kind ?? null);
  }
  trial.kind = 'private-note';
  assert.throws(() => projectLedger(entry.ledger), /invalid ledger trial/);
  const report = observeTeam({ ...batch, records: [directRecord(entry)] });
  assert.equal(report.works[0].trials[0].kind, null);
  assert.doesNotMatch(JSON.stringify(report), /private-note/);
  delete trial.kind;
  entry.attempts[0].usage.complete = 'true';
  assert.equal(observeWorkRecords({ ...batch, jobs: [entry] }).usage.total, null);
});

test('外部の種別は台帳の件数に含めず、未知でも両CLIで実測を保持する', () => {
  const entry = job('external');
  const checked = { project, workId: entry.workId, verified: true };
  for (const kind of [undefined, null, 'unexpected', 'infra-retry']) {
    entry.external = [{ id: 'outside', role: 'local-review', state: 'completed', started: 12, ended: 18, kind }];
    const { input, snapshots: [snapshot] } = projectWorkBatch(batch, [{ job: entry, checked }]);
    assert.equal(input.jobs[0].external[0].kind, kind);
    assert.equal(snapshot.infraRetries, 0);
    assert.equal(snapshot.unknownKinds, 0);
    for (const fromWork of [true, false]) {
      const result = read(input.jobs, fromWork);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /unexpected/);
      const [row] = JSON.parse(result.stdout).works;
      assert.equal(row.trials.find(t => t.role === 'local-review').kind, kind === 'infra-retry' ? kind : null);
      assert.equal(row.usage.observed.total, 15);
    }
  }
});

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
    assert.throws(() => observeTeam({ ...batch, records: jobs.map(directRecord) }));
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
  for (const effort of ['high', 'low']) {
    const versions = [{ ...version, local: { ...version.local, effort } }];
    const projected = projectOne(entry, undefined, { versions });
    assert.equal(projected.input.jobs[0].external[0].effort, effort);
    assert.equal(observeWorkRecords(projected.input).trends.cohorts[0].localReviewEffort, effort);
  }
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

function selectLedger(workId) {
  return (ledger, previousLedger) => ({
    job: { project, workId, ledger }, checked: { project, workId, previousLedger, verified: true }
  });
}

test('台帳の写しをまとめる前にすべての方式を照合し、順序で矛盾を隠さない', () => {
  const workId = 'saved';
  const valid = newWork(workId, { reviewMode: 'two-source' }, 10);
  const changed = newWork(workId, { reviewMode: 'four-source' }, 10);
  changed.reviewMode = 'two-source';
  const unmarked = { workId, start: 10, attempts: [] };
  const invalid = { ...unmarked, reviewMode: undefined };
  const select = selectLedger(workId);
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
  const select = selectLedger(workId);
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

test('2経路の最新の保存一組から件数を読み、再訪前の結果や部分的な写しを混ぜない', () => {
  const workId = 'daily';
  const ledger = newWork(workId, { reviewMode: 'two-source' }, 10);
  reserve(ledger, { id: 'dev', role: 'worker', agent: 'private-worker' }, 11);
  settle(ledger, 'dev', 'completed', 12);
  const versions = [targetId, sha256('other'), targetId].map((targetId, i) => ({ reviewRound: i + 1, targetId }));
  const input = {
    work: ledger, targetId, requiredTests: ['suite'],
    tests: [{ name: 'suite', targetId, exit: 0, count: 1, source: 'process' }],
    reviews: externalReviews({ workId, targetId, head: 'a'.repeat(40), localRef: 'private-local',
      cloudRef: 'private-cloud', mappingEvidence: 'tree', ciEvidence: 'checks' }),
    findingDispositions: []
  };
  const saved = () => JSON.parse(JSON.stringify({ reviewRound: 3, input, result: finish(input) }));
  let turnUsage, metrics;
  const read = (...reviews) => projectWorkBatch(batch, [{
    job: { project, workId, ledger },
    checked: { project, workId, verified: true, versions, reviews, turnUsage, metrics }
  }]).snapshots[0].review;
  const ready = input.reviews;
  input.reviews = { previous: [] };
  assert.deepEqual(read(saved()).issues, ['review-blocked']);
  for (const reviews of [{ ...ready, local: null }, { ...ready, cloud: { ...ready.cloud, readOk: false } }]) {
    input.reviews = reviews;
    assert.deepEqual(read(saved()).issues, ['review-blocked', 'review-unavailable']);
  }
  input.reviews = ready;
  const clean = saved();
  const result = read(clean);
  assert.equal(result.last.outcome, 'zero');
  assert.deepEqual(result.last.bySource, { 'local-review': 0, 'cloud-review': 0 });
  assert.doesNotMatch(JSON.stringify(result), /private-|suite/);
  assert.deepEqual(read(clean, structuredClone(clean)), result);
  versions[2].regular = { targetId, started: 15, ended: 16 };
  versions[2].local = { session: 's', turn: 't', targetId, model: 'gpt-6.2-sol', effort: 'low',
    started: 20, ended: 25, exit: 0 };
  turnUsage = { records: [{ type: 'token_usage_record', timestamp: 22,
    payload: { thread_id: 's', turn_id: 't', response_id: 'r',
      usage: { input_tokens: 3, cached_input_tokens: 1, output_tokens: 2, total_tokens: 5 } } }] };
  for (const mismatch of [{ exit: 1 }, { state: 'stopped' }, { effort: 'high' }, { complete: false }]) {
    const local = versions[2].local;
    versions[2].local = { ...local, ...mismatch };
    assert.throws(() => read(clean));
    versions[2].local = local;
  }
  const running = [{ id: 'before', targetId, role: 'local-review', state: 'running', started: 20, observedThrough: 24 }];
  const partial = { ...versions[2].local, attemptId: 'before', ended: undefined };
  const measure = local => projectWorkBatch(batch, [{
    job: { project, workId, ledger, external: running },
    checked: { project, workId, verified: true, versions: [{ ...versions[2], local }], reviews: [clean] }
  }]).snapshots[0];
  assert.equal(measure(partial).review.last.outcome, 'zero');
  assert.ok(measure(partial).issues.includes('external-window-unavailable'));
  assert.throws(() => measure({ ...partial, state: 'stopped' }));
  const supplement = effort => projectWorkBatch(batch, [{ job: { project, workId, ledger },
    checked: { project, workId, verified: true, reviews: [clean],
      versions: [{ targetId, reviewRound: 3, local: { session: 's', turn: 't', targetId, attemptId: 'late' } }],
      responses: [{ workId, session: 's', turn: 't', targetId, attemptId: 'late', effort, records: [] }] }
  }]).snapshots[0];
  assert.equal(supplement('low').review.last.outcome, 'zero');
  assert.throws(() => supplement('high'));
  versions.push(structuredClone(versions[2]));
  assert.deepEqual(read(clean), result);
  versions[3].regular = { targetId, started: 17, ended: 18 };
  assert.throws(() => read(clean));
  versions.pop();
  // 同じ正規検査窓で Cloud のみ再取得。E1 の検査番号と対象版数は増やさない。
  versions[2].version = 1;
  metrics = { versions: 1, checks: [{ version: 1, nodeSeconds: 0.001 }] };
  versions.push({ ...versions[2], reviewRound: 4 });
  assert.throws(() => read(clean));
  assert.deepEqual(read({ ...clean, reviewRound: 4 }), result);
  versions[3].local = { ...versions[2].local };
  versions[2].local.rawRef = 'other-ref';
  assert.throws(() => read({ ...clean, reviewRound: 4 }));
  versions[2].local.rawRef = 'private-local';
  assert.deepEqual(read({ ...clean, reviewRound: 4 }), result);
  versions[3].local.turn = 'next-turn';
  assert.throws(() => read({ ...clean, reviewRound: 4 }));
  const next = structuredClone(clean);
  next.input.reviews.local.rawRef = 'next-local';
  next.result = finish(next.input);
  assert.deepEqual(read({ ...next, reviewRound: 4 }), result);
  const cross = structuredClone(next);
  cross.input.reviews.cloud.rawRef = 'private-local';
  cross.result = finish(cross.input);
  assert.throws(() => read({ ...cross, reviewRound: 4 }));
  delete versions[3].local;
  assert.deepEqual(read({ ...clean, reviewRound: 4 }), result);
  versions[2].local.exit = 1;
  assert.throws(() => read({ ...clean, reviewRound: 4 }));
  versions[2].local.exit = 0;
  versions.pop();
  metrics = undefined;
  assert.deepEqual(read({ reviewRound: 3, input, result: finish(input) }, clean), result);
  versions.reverse();
  assert.throws(() => read(clean));
  versions.reverse();
  assert.equal(read().last, null);
  for (const alter of [
    copy => { copy.reviewRound = 1; },
    copy => { copy.input.workId = 'another'; },
    copy => { copy.result.findingSummary.reviewMode = 'four-source'; },
    copy => { copy.input.work.start++; },
    copy => { delete copy.input.reviews.cloud; },
    copy => { copy.result.findingSummary.bySource['cloud-review']++; }
  ]) {
    const other = structuredClone(clean);
    alter(other);
    assert.throws(() => read(other));
    assert.throws(() => read(clean, other));
    assert.throws(() => read(other, clean));
  }
  input.reviews.local.findings.push({ severity: 'P2', cause: 'private-cause' });
  input.reviews.local.count++;
  const pending = saved();
  assert.deepEqual(read(pending).issues, ['review-blocked']);
  assert.equal(read(pending).last, null);
  assert.throws(() => read(pending, clean));
  input.reviews.cloud.rawRef = 'private-local';
  assert.equal(read(saved()).last, null);

  // 同じ原因が別原文で再発したら、前の修正で今回分を閉じない。
  input.reviews.cloud.rawRef = 'private-cloud';
  const prior = { ...pending.result.findingSummary.carryForward[0],
    severity: 'P3', rawRef: 'old-local', targetId: versions[1].targetId };
  input.reviews.previous = [prior];
  input.findingDispositions = [{ finding: prior, action: 'fix', status: 'fixed', established: true,
    requiresFix: true, requirement: 'contract', condition: 'case', impact: 'failure',
    evidence: 'regression', decidedBy: 'lead', verifiedTargetId: targetId }];
  assert.equal(read(saved()).last, null);
  input.reviews.local.findings = [];
  input.reviews.local.count = 0;
  const corrected = read(saved());
  assert.equal(corrected.last.outcome, 'justified');
  assert.equal(corrected.last.carried, 1);
  assert.equal(corrected.last.latest, 0);
  assert.doesNotMatch(JSON.stringify(corrected), /private-|old-local/);

  // 欄が存在すること自体が処置の判定を変える場合は、保存前の保留を消さない。
  const decision = { ...input.findingDispositions[0], action: 'defer', status: 'non-blocking', requiresFix: false };
  const current = { ...decision.finding, targetId, rawRef: 'private-local' };
  input.reviews.previous = [];
  input.reviews.local.findings = [{ severity: current.severity, cause: current.cause }];
  input.reviews.local.count = 1;
  input.findingDispositions = [{ ...decision, finding: current, verifiedTargetId: undefined }];
  const live = { reviewRound: 3, input, result: finish(input) };
  assert.deepEqual(read(live).issues, ['review-blocked']);
  assert.throws(() => read(saved()));
  delete input.findingDispositions[0].verifiedTargetId;
  assert.equal(read(saved()).last.outcome, 'justified');
});
