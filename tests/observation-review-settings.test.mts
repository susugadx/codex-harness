import test from 'node:test';
import assert from 'node:assert/strict';
import { batch, job, project, targetId } from './helpers/observation-work-fixture.mts';
import { sha256 } from '../scripts/lib/target.mjs';
import { observeWorkRecords } from '../scripts/lib/work-observation.mjs';
import { projectWorkBatch } from '../scripts/lib/work-evidence.mjs';
import { field, present } from './helpers/team-observation-fixture.mts';
import type { Turn } from './helpers/work-evidence-fixture.mts';

function comparisonJob(match: string, arm: string) {
  const row = job(match + arm, { reviewMode: 'two-source' });
  row.attempts[0].effort = arm === 'A' ? 'xhigh' : 'high';
  return { ...row, match: sha256(match), arm, interventions: 0, transcriptions: 0,
    quality: { requiredChecks: 'passed', followupMs: 1000, regressions: 0, reopened: 0, incorrectDecisions: 0,
      severity: 'none', unresolvedMajor: false } };
}

const twoPairs = () => ['pair1', 'pair2'].flatMap(match => ['A', 'B'].map(arm => comparisonJob(match, arm)));
const compare = (jobs: ReturnType<typeof twoPairs>) => {
  const report = observeWorkRecords({ ...batch, jobs,
    comparison: { base: 'A', candidate: 'B', minPairs: 2, followupMs: 1000 } });
  return { ...report, comparison: present(report.comparison) };
};

function localTrial(workId: string, effort: string | null, id = 'local', started = 21) {
  return { id, role: 'local-review', targetId, started, ended: started + 6, state: 'completed',
    model: 'gpt-6.2-sol', effort, speed: 'standard', verified: true, modelEvidence: sha256(workId + id),
    usage: { scope: 'exclusive', source: 'codex-turn', mode: 'events', complete: true,
      rows: [{ id: sha256('usage-' + workId + id), at: started + 3, counts: { input: 5, output: 1 } }] } };
}

test('日常の傾向はローカルの保存強度で分け、親の強度や現在の既定値で補わない', () => {
  const settings = { high: ['high'], low: ['low'], mixed: ['high', 'low'], unknown: [null] };
  const jobs = Object.values(settings).map((efforts, index) => {
    const row = job('observed-' + index, { reviewMode: 'two-source' });
    row.external = efforts.map((effort, i) => localTrial(row.workId, effort, 'local' + i));
    return row;
  });
  const { trends, works } = observeWorkRecords({ ...batch, jobs });
  assert.deepEqual(trends.cohorts.map(c => [c.localReviewEffort, c.outcomes.accepted]),
    [['high', 1], ['low', 1], ['mixed', 1], ['unknown', 1]]);
  for (const cohort of trends.cohorts) {
    const { workKeys } = cohort.byParent['gpt-6.2-sol/high/standard'];
    assert.equal(workKeys.length, 1);
    const { localReview } = present(works.find(w => w.key === workKeys[0]));
    assert.equal(localReview.effort, cohort.localReviewEffort);
    assert.deepEqual(localReview.trials.map(t => t.effort).sort(), field(settings, cohort.localReviewEffort));
  }
});

test('受入までの試行が欠けた仕事を残りの強度で確定せず、確認できた実測は残す', () => {
  const row = job('partial', { reviewMode: 'two-source' });
  const high = { targetId, session: 'saved', turn: 'first', model: 'gpt-6.2-sol', effort: 'high', started: 12, exit: 0 };
  const low = { ...high, turn: 'second', effort: 'low', started: 22, ended: 28 };
  function view(...turns: Turn[]) {
    const versions = turns.map(local => ({ targetId, local }));
    const { input } = projectWorkBatch(batch, [{ job: row,
      checked: { project, workId: row.workId, verified: true, versions } }]);
    return observeWorkRecords(input);
  }
  const partial = view(high, low);
  assert.equal(partial.trends.cohorts[0].localReviewEffort, 'unknown');
  assert.equal(partial.works[0].localReview.inventoryComplete, false);
  assert.equal(partial.works[0].localReview.effort, 'unknown');
  assert.equal(partial.works[0].trials.find(t => t.role === 'local-review')?.effort, 'low');
  assert.equal(partial.stages['local-review'].elapsedObservedMs, 6);
  assert.equal(view({ ...high, ended: 20 }, low).trends.cohorts[0].localReviewEffort, 'mixed');
  assert.equal(view(low).trends.cohorts[0].localReviewEffort, 'low');
  row.inventoryComplete = false;
  assert.equal(view(low).trends.cohorts[0].localReviewEffort, 'unknown');
});

test('受入までの強度は前期の試行キーまでたどれ、当期の消費と受入後の活動を分ける', () => {
  const row = job('history', { reviewMode: 'two-source' });
  row.external = [localTrial(row.workId, 'high', 'first', 12), localTrial(row.workId, 'low', 'next'),
    localTrial(row.workId, 'low', 'after', 40)];
  const report = (start: number, end: number) => observeWorkRecords({ ...batch, period: { start, end }, jobs: [row] });
  const previous = report(10, 20).works[0];
  const { works: [current], trends } = report(20, 60);
  const evidence = (work: typeof current, start: number) => {
    const { key, model, effort } = present(work.trials.find(t => t.role === 'local-review' && t.started === start));
    return { key, model, effort };
  };
  const first = evidence(previous, 12), next = evidence(current, 21);
  assert.equal(current.key, previous.key);
  assert.equal(current.localReview.inventoryComplete, true);
  assert.equal(current.localReview.effort, 'mixed');
  assert.deepEqual(new Set(current.localReview.trials), new Set([first, next]));
  assert.equal(trends.cohorts[0].localReviewEffort, current.localReview.effort);
  assert.equal(current.usage.total?.total, 12);
  assert.equal(current.stages['local-review'].elapsedInPeriodMs, 12);
  assert.equal(evidence(current, 40).effort, 'low');
});

test('受入確認前は申告後の期間内試行も含め、確認後だけ受入時点で強度を区切る', () => {
  const row = job('boundary', { reviewMode: 'two-source' });
  row.external = [localTrial(row.workId, 'high'), localTrial(row.workId, 'low', 'later', 40)];
  const period = () => observeWorkRecords({ ...batch, jobs: [row] }).trends.cohorts[0];
  assert.equal(period().localReviewEffort, 'high');
  row.acceptedTarget = sha256('unverified');
  assert.equal(period().outcomes['acceptance-unconfirmed'], 1);
  assert.equal(period().localReviewEffort, 'mixed');
  delete row.acceptedAt;
  assert.equal(period().localReviewEffort, 'mixed');
});

test('期間開始時の終端は強度に含め、前期の時間や利用量を繰り越さない', () => {
  for (const state of ['failed', 'stopped', 'completed'] as const) {
    const row = job('cutoff', { reviewMode: 'two-source' });
    delete row.acceptedAt;
    const prior = { ...localTrial(row.workId, 'high'), state };
    row.external = [prior];
    const period = (start: number) => observeWorkRecords({ ...batch, period: { start, end: 60 }, jobs: [row] });
    const atEnd = period(prior.ended);
    const stage = atEnd.stages['local-review'];
    assert.equal(atEnd.trends.cohorts[0].localReviewEffort, 'high');
    const previous = observeWorkRecords({ ...batch, period: { start: 10, end: prior.ended }, jobs: [row] });
    const saved = previous.works[0].trials.find(t => t.role === 'local-review');
    assert.ok(saved);
    assert.deepEqual(atEnd.works[0].localReview.trials, [{ key: saved.key, model: saved.model, effort: saved.effort }]);
    if (state !== 'completed') assert.equal(stage[state], 1);
    assert.equal(stage.elapsedInPeriodMs, 0);
    assert.equal(atEnd.usage.total?.total, 0);
    row.external.push(localTrial(row.workId, 'low', 'retry', 40));
    assert.equal(period(prior.ended).trends.cohorts[0].localReviewEffort, 'mixed');
    assert.equal(period(prior.ended + 1).trends.cohorts[0].localReviewEffort, 'low');
  }
});

test('期首と期末の再試行で終端・観測時間・イベントと強度の対象を区別する', () => {
  const row = job('retry', { reviewMode: 'two-source' });
  delete row.acceptedAt;
  const low = localTrial(row.workId, 'low', 'retry', 40);
  for (const state of ['failed', 'stopped'] as const) {
    for (const [started, ended, terminations, elapsed, tokens, effort] of [
      [21, 26, 0, 6, 6, 'low'],
      [21, 27, 1, 6, 6, 'mixed'],
      [21, 28, 1, 7, 6, 'mixed'],
      [27, 27, 1, 6, 12, 'mixed'],
      [54, 60, 0, 12, 12, 'mixed'],
      [60, 60, 0, 6, 6, 'low'],
    ] as const) {
      const high = { ...localTrial(row.workId, 'high', 'first', started), ended, state };
      high.usage.rows[0].at = started;
      row.external = [low, high];
      const report = observeWorkRecords({ ...batch, period: { start: 27, end: 60 }, jobs: [row] });
      const [work] = report.works;
      const stage = report.stages['local-review'];
      assert.deepEqual(work.stages['local-review'], stage);
      assert.equal(stage[state], terminations);
      assert.equal(stage.elapsedInPeriodMs, elapsed);
      assert.equal(work.usage.total?.total, tokens);
      assert.equal(report.usage.total?.total, tokens);
      assert.equal(work.localReview.effort, effort);
      assert.equal(report.trends.cohorts[0].localReviewEffort, effort);
    }
  }
});

test('High 同士と Low 同士の比較を維持し、対の内外や仕事内で混在する強度を合算しない', () => {
  const measure = (efforts: readonly (readonly string[])[]) => {
    const jobs = twoPairs();
    jobs.forEach((row, i) => {
      row.external = efforts[i].map((effort, n) => localTrial(row.workId, effort, 'local' + n));
    });
    jobs[1].quality.regressions = 1;
    return compare(jobs);
  };
  const high = ['high'], low = ['low'], absent: string[] = [];
  for (const setting of [high, low, absent]) {
    const report = measure(Array<string[]>(4).fill(setting));
    assert.equal(report.comparison.matched, 2);
    assert.equal(report.comparison.overall?.reduction, 0);
    assert.ok(report.candidate?.key);
  }
  const mixed = ['low', 'high'];
  for (const [settings, mismatches] of [
    [[high, low, low, low], 1], [[high, high, low, low], 0], [[mixed, mixed, mixed, mixed], 2],
    [[mixed, mixed.toReversed(), high, high], 1],
    [[absent, absent, low, low], 0], [[high, high, absent, absent], 0], [[absent, high, low, low], 1],
  ] as const) {
    const { comparison, candidate } = measure(settings);
    assert.equal(comparison.matched, 2 - mismatches);
    assert.equal(comparison.unmatched, 2 * mismatches);
    assert.equal(comparison.settingsMismatch, mismatches);
    assert.equal(comparison.overall?.base.measured, 2);
    assert.equal(comparison.adverseEvidence.length, 2);
    assert.equal(comparison.overallReason, 'different-metered-settings');
    assert.equal(comparison.overall?.reduction, null);
    assert.equal(comparison.byModel['gpt-6.2-sol'].reduction, null);
    assert.equal(comparison.regressionsPresent, true);
    assert.equal(candidate, null);
  }
  assert.equal(measure(Array<string[]>(4).fill(['medium'])).comparison.matched, 0);
});

test('速度欠測でも既知の強度差と確認済みの試行の有無を残し、欠測から差を推定しない', () => {
  for (const [left, right, complete, mismatches] of [
    [['high'], ['low'], true, 1], [['low'], ['high'], false, 1], [['low', 'high'], ['low'], true, 1],
    [['low'], ['low'], true, 0], [[null], ['low'], true, 0], [[], ['low'], true, 1], [[], ['low'], false, 0],
  ] as const) {
    const jobs = twoPairs();
    for (const [index, settings] of [left, right].entries()) {
      const row = jobs[index];
      row.external = settings.map((effort, i) => localTrial(row.workId, effort, 'local' + i));
    }
    jobs[0].inventoryComplete = complete;
    delete present(jobs[1].external)[0].speed;
    const { comparison } = compare(jobs);
    assert.equal(comparison.settingsMismatch, mismatches);
    assert.equal(comparison.matched, 1);
    assert.equal(comparison.unmatched, 2);
    assert.equal(comparison.overallReason, 'insufficient-matched-coverage');
    jobs[0].ledger.reviewMode = 'four-source';
    assert.equal(compare(jobs).comparison.settingsMismatch, 1);
  }
});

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
