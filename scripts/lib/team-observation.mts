import { isDeepStrictEqual } from 'node:util';
import { ledgerRoles, retrospective } from './work.mjs';
import { digest, list, type TrialRole } from './work-trials.mjs';
import { measureTeamUsage, type Measurement, type Period } from './usage-measurement.mjs';
import { classes, counts, externalRoles, hash, normalizeRecord, observationTrialKey, outcomes,
  timestamp, validateInventory, type ObservationRecord, type ObservationRun } from './observation-input.mjs';

export { modelInput, normalizeRecord, observationWorkKey, trialKind, usageInput, validateInventory,
  validTrialState } from './observation-input.mjs';

const supportedPlans = [['A', 'B'], ['B', 'B63'], ['A', 'C'], ['B', 'C']] as const;
type SupportedPlan = typeof supportedPlans[number];
type Arm = NonNullable<ObservationRecord['arm']>;
type Count = number | null;
type Totals = Measurement['total'];
type Usage = ReturnType<typeof measured>;
type UsageEntry = { run: ObservationRun; usage: Usage };
type Phase = ReturnType<typeof phaseTimes>;
type Entry = { run: ObservationRun; finished: boolean; starts: boolean; interval: [number, number] | null;
  durationConfirmed: boolean } & ({ usage: null; times: null } | { usage: Usage; times: Phase });
type Outcome = typeof outcomes[number];
type LocalReview = ReturnType<typeof localReviewEvidence>;
type ReportWork = Omit<ObservationRecord, 'outcome'> & { outcome: Outcome; localReview: LocalReview };
type Lifetime = ReturnType<typeof usageTotals> & { targetConfirmed: boolean };
interface ComparisonWork extends ReportWork {
  usageRuns: ObservationRun[]; nonzeroUsageRuns: ObservationRun[]; possibleUsageRuns: ObservationRun[];
  lifetime: Lifetime;
}
interface TrendReport {
  work: ReportWork; lifetime: Lifetime; usageRuns: ObservationRun[]; accepted: boolean; priorAccepted: boolean;
  view: { elapsedThroughAcceptanceMs: Count };
}
type TotalReason = Measurement['reasons'][number] | 'inventory-unconfirmed' | 'no-trials'
  | 'target-unconfirmed' | 'total-overflow' | 'acceptance-target-unconfirmed';
interface PlanFields {
  base?: unknown; candidate?: unknown; minPairs?: unknown; followupMs?: unknown; inventoryComplete?: boolean;
}
interface InputFields {
  schemaVersion?: unknown; scopeId?: unknown; period?: unknown; records?: unknown;
  inventoryComplete?: unknown; comparison?: unknown;
}
function checkInventory(input: InputFields): asserts input is InputFields & {
  inventoryComplete?: boolean; comparison?: PlanFields;
} {
  validateInventory(input.inventoryComplete, input.comparison);
}
const fields = (value: unknown): object =>
  value !== null && (typeof value === 'object' || typeof value === 'function') ? value : {};

// 登録時と同じキー集合を走査する箇所に限る。
function registered<K, V>(map: Map<K, V>, key: K) {
  const value = map.get(key);
  if (value === undefined) throw new Error('missing observation entry');
  return value;
}

// 比較条件には当時の実測を使う。ローカル以外の独立検査は従来どおり High。
function validCheckSetting(run: ObservationRun) {
  if (run.role === 'local-review') return run.model === 'gpt-6.2-sol' && (run.effort === 'high' || run.effort === 'low');
  if (run.role === 'harness-qa' || run.role === 'harness-reviewer') {
    return run.model === 'gpt-6.2-sol' && run.effort === 'high';
  }
  return true;
}

// 強度と根拠を同じ試行集合から一度だけ求める。期間外の時間や利用量は含めない。
function localReviewEvidence(workKey: string, runs: ObservationRun[], inventoryComplete: boolean) {
  const trials = runs.filter(run => run.role === 'local-review')
    .map(({ id, model, effort }) => ({ key: observationTrialKey(workKey, id), model, effort }));
  const efforts = new Set(trials.map(trial => trial.effort));
  const effort = !inventoryComplete ? 'unknown' : efforts.size > 1 ? 'mixed' : trials[0]?.effort ?? 'unknown';
  return { inventoryComplete, effort, trials } as const;
}

function sum(values: Count[]) {
  if (!values.length || !values.every(value => value !== null)) return null;
  const value = values.reduce((total, value) => total + value, 0);
  return Number.isSafeInteger(value) ? value : null;
}

function sumUsage(rows: Totals[]): Totals {
  if (!rows.length) return null;
  const total = (key: typeof counts[number]) => sum(rows.map(row => row?.[key] ?? null));
  return { input: total('input'), cachedInput: total('cachedInput'), output: total('output'),
    reasoning: total('reasoning'), total: total('total') };
}

function observedInterval(trial: ObservationRun, period: Period): [number, number] | null {
  const last = trial.ended ?? trial.observedThrough;
  if (last === null || (trial.ended === null && last <= period.start)) return null;
  return [Math.max(trial.started, period.start), Math.min(last, period.end)];
}

function phaseTimes(trial: ObservationRun, period: Period, starts: boolean) {
  const last = trial.observedThrough ?? trial.ended;
  const inWindow = last !== null && starts && last <= period.end;
  const phaseCoverageComplete = inWindow && last >= Math.min(trial.ended ?? period.end, period.end);
  return { activeMs: inWindow ? trial.activeMs : null, waitingMs: inWindow ? trial.waitingMs : null, phaseCoverageComplete };
}

function stageTotals(entries: Entry[], inventoryComplete: boolean, roles: TrialRole[]) {
  return Object.fromEntries([...roles, ...externalRoles].map(role => {
    const phase = entries.filter(entry => entry.run.role === role);
    const trials = phase.filter(entry => entry.usage !== null);
    const times = trials.map(entry => entry.times);
    const active = times.map(trial => trial.activeMs);
    const waiting = times.map(trial => trial.waitingMs);
    const observedActive = active.filter(value => value !== null);
    const observedWaiting = waiting.filter(value => value !== null);
    const activeMissing = times.filter(trial => !trial.phaseCoverageComplete || trial.activeMs === null).length;
    const waitingMissing = times.filter(trial => !trial.phaseCoverageComplete || trial.waitingMs === null).length;
    const elapsed = trials.map(({ interval }) => interval ? interval[1] - interval[0] : null);
    const durationUnconfirmed = trials.filter(entry => !entry.durationConfirmed).length;
    const completeTotal = (values: Count[], missing: number) => {
      if (!inventoryComplete || missing) return null;
      return values.length === 0 ? 0 : sum(values);
    };
    return [role, {
      inventoryComplete,
      starts: trials.filter(entry => entry.starts).length,
      startedOrCarried: trials.filter(entry => entry.starts || entry.interval).length,
      durationUnconfirmed,
      failed: phase.filter(entry => entry.finished && entry.run.state === 'failed').length,
      stopped: phase.filter(entry => entry.finished && entry.run.state === 'stopped').length,
      elapsedInPeriodMs: completeTotal(elapsed, durationUnconfirmed),
      elapsedObservedMs: sum(elapsed.filter(value => value !== null)),
      activeMs: completeTotal(active, activeMissing),
      activeObservedMs: sum(observedActive), activeMissing,
      waitingMs: completeTotal(waiting, waitingMissing),
      waitingObservedMs: sum(observedWaiting), waitingMissing,
    }];
  }));
}

function observedUsage(rows: Usage[]) {
  const observed = rows.filter(row => row.observed);
  return {
    observed: sumUsage(observed.map(row => row.observed)),
    observationKeys: [...new Set(observed.flatMap(row => row.observationKeys))].sort(),
  };
}

function modelTotals(entries: UsageEntry[], complete: boolean) {
  const groups = new Map<string, { rows: Usage[]; missingTarget: boolean }>();
  for (const { run, usage } of entries) {
    const model = run.confirmedNonAi ? 'non-ai-ci' : run.model ?? 'unknown';
    const group = groups.get(model) ?? { rows: [], missingTarget: false };
    if (run.targetId === null) group.missingTarget = true;
    else group.rows.push(usage);
    groups.set(model, group);
  }
  return Object.fromEntries([...groups.keys()].sort().map(model => {
    const { rows, missingTarget } = registered(groups, model);
    return [model, {
      ...observedUsage(rows),
      total: complete && !missingTarget && rows.every(row => row.total) ? sumUsage(rows.map(row => row.total)) : null,
    }];
  }));
}

function usageTotals(entries: UsageEntry[], complete: boolean) {
  const reasons = new Set<TotalReason>();
  if (complete && !entries.length) {
    const empty = { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0 };
    return { observed: empty, total: empty, observationKeys: [], reasons: [...reasons], byModel: modelTotals(entries, complete),
      unattributed: { trials: 0, ...observedUsage([]) } };
  }
  const located: Usage[] = [], unlocated: Usage[] = [];
  for (const { run, usage } of entries) {
    (run.targetId === null ? unlocated : located).push(usage);
    for (const reason of usage.reasons) reasons.add(reason);
  }
  const confirmed = complete && !unlocated.length && located.every(row => row.total);
  const combined = confirmed ? sumUsage(located.map(row => row.total)) : null;
  const total = combined?.total != null ? combined : null;
  if (!complete) reasons.add('inventory-unconfirmed');
  if (!entries.length) reasons.add('no-trials');
  if (unlocated.length) reasons.add('target-unconfirmed');
  if (confirmed && !total) reasons.add('total-overflow');
  return { ...observedUsage(located), total, reasons: [...reasons].sort(), byModel: modelTotals(entries, complete),
    unattributed: { trials: unlocated.length, ...observedUsage(unlocated) } };
}

function statistics(values: Count[]) {
  const sorted = values.filter(value => value !== null).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : sorted[middle - 1] / 2 + sorted[middle] / 2;
  return { measured: sorted.length, missing: values.length - sorted.length,
    min: sorted.at(0) ?? null, median: sorted.length ? median : null, max: sorted.at(-1) ?? null };
}

const astraDelegate = (run: ObservationRun) => ['worker', 'explorer'].includes(run.role) && run.model?.endsWith('-astra');

function verifiedConditions(work: ComparisonWork, needsAstra: boolean) {
  if (!work.complete || work.arm === null || work.runs.some(run => run.targetId === null)) return null;
  const ai = work.runs.filter(run => !run.confirmedNonAi);
  const parents = ai.filter(run => run.role === 'parent');
  const astra = ai.filter(astraDelegate);
  const astraModel = work.arm === 'B63' ? 'gpt-6.3-astra' : 'gpt-6.2-astra';
  const parentModel = work.arm === 'C' ? 'gpt-6.3-astra' : 'gpt-6.2-sol';
  const parentEffort = { A: 'xhigh', B: 'high', B63: 'high', C: 'medium' }[work.arm];
  if (!work.usageRuns.some(run => parents.includes(run)) || (work.arm === 'C' && !work.isolated) ||
      !parents.every(run => run.model === parentModel && run.effort === parentEffort) ||
      (needsAstra && !work.usageRuns.some(run => astra.includes(run))) ||
      !astra.every(run => run.model === astraModel && run.effort === 'high') ||
      ai.some(run => !run.model || !run.effort || !run.speed || !validCheckSetting(run))) return null;
  return comparisonSettings(ai);
}

function comparisonSettings(runs: ObservationRun[]) {
  const settings = runs.filter(run => !run.confirmedNonAi).map(run => {
    const model = run.role === 'parent' ? 'parent' : astraDelegate(run) ? 'astra' : run.model;
    const effort = run.role === 'parent' ? 'parent' : run.effort;
    return [run.role, model, effort, run.speed].join('/');
  });
  return [...new Set(settings)].sort();
}

function observedSettingsDiffer(prior: ComparisonWork, next: ComparisonWork) {
  if (prior.lifetime.total?.total === 0 || next.lifetime.total?.total === 0) return false;
  const knownPrior = comparisonSettings(prior.nonzeroUsageRuns);
  const knownNext = comparisonSettings(next.nonzeroUsageRuns);
  const possiblePrior = new Set(comparisonSettings(prior.possibleUsageRuns));
  const possibleNext = new Set(comparisonSettings(next.possibleUsageRuns));
  return knownPrior.some(setting => !possibleNext.has(setting)) ||
    knownNext.some(setting => !possiblePrior.has(setting));
}

// 速度や別の試行が欠けても実測済みの強度差は分かる。試行なしは一覧の確認が必要。
function localSettingsDiffer(left: LocalReview, right: LocalReview) {
  const trials = [...left.trials, ...right.trials];
  const known = new Set(trials.map(trial => trial.effort).filter(effort => effort !== null));
  return known.size > 1 || (trials.length > 0 &&
    [left, right].some(side => side.inventoryComplete && side.trials.length === 0));
}

function compareCohort(works: ComparisonWork[], plan: { base: Arm; candidate: Arm; minPairs: number; followupMs: number },
  inventoryComplete: boolean, reusedMatches: Set<string>) {
  const { base, candidate, minPairs, followupMs } = plan;
  const groups = new Map<string, ComparisonWork[]>();
  let unmatched = 0;
  for (const work of works) {
    if (!work.match || reusedMatches.has(work.match) || !work.lifetime.targetConfirmed) {
      unmatched++;
      continue;
    }
    const group = groups.get(work.match) ?? [];
    group.push(work);
    groups.set(work.match, group);
  }
  const pairs: [ComparisonWork, ComparisonWork][] = [];
  let conditionsUnconfirmed = 0;
  let unmatchedPairs = 0;
  let settingsMismatch = 0;
  const localEfforts = new Set<LocalReview['effort']>();
  for (const group of groups.values()) {
    const prior = group.find(work => work.arm === base);
    const next = group.find(work => work.arm === candidate);
    if (group.length !== 2 || !prior || !next || prior.acceptedTarget !== next.acceptedTarget) {
      unmatched += group.length;
      continue;
    }
    pairs.push([prior, next]);
    const needsAstra = candidate === 'B63' || prior.difficulty === 'unknown-cause';
    const a = verifiedConditions(prior, needsAstra);
    const b = verifiedConditions(next, needsAstra);
    // 欠測と既知の違いを別々に記録し、両方に該当する対も一度だけ除く。
    const incomplete = !a || !b;
    const mismatch = prior.reviewMode !== next.reviewMode || localSettingsDiffer(prior.localReview, next.localReview) ||
      (!incomplete && (!isDeepStrictEqual(a, b) ||
        !isDeepStrictEqual(comparisonSettings(prior.usageRuns), comparisonSettings(next.usageRuns)) ||
        observedSettingsDiffer(prior, next)));
    if (incomplete) conditionsUnconfirmed++;
    if (mismatch) settingsMismatch++;
    if (incomplete || mismatch) unmatchedPairs++;
    else localEfforts.add(prior.localReview.effort); // ローカル試行のない旧実験も一つの条件として扱う。
  }
  const tokenValue = (work: ComparisonWork, model: string) => work.lifetime.byModel[model]?.total?.total ?? null;
  const tokenModels = [...new Set(pairs.flat().flatMap(work => Object.keys(work.lifetime.byModel)))]
    .filter(model => model !== 'non-ai-ci').sort();
  // 組の中で方式が揃っていても、異なる検査条件の組を合わせて最低組数を満たさない。
  const modes = new Set(works.map(work => work.reviewMode));
  const coverageReason = !inventoryComplete || unmatched > 0 || conditionsUnconfirmed > 0 || pairs.length < minPairs
    ? 'insufficient-matched-coverage' : (settingsMismatch > 0 || localEfforts.size > 1) ? 'different-metered-settings'
      : modes.size > 1 ? 'different-review-modes' : null;
  const isComparable = coverageReason === null;
  const completeUsage = pairs.every(pair => pair.every(work => work.lifetime.total !== null));
  type RoleReason = 'different-model-role-mix' | 'different-metered-settings' | null;
  const compareValues = (left: Count[], right: Count[], roleReason: RoleReason) => {
    const first = statistics(left);
    const second = statistics(right);
    let reason: typeof coverageReason | RoleReason | 'missing-comparable-usage' | 'zero-baseline' = coverageReason;
    if (reason === null) {
      if (!completeUsage || first.missing || second.missing) reason = 'missing-comparable-usage';
      else if (roleReason) reason = roleReason;
      else if (first.median === 0) reason = 'zero-baseline';
    }
    return { base: first, candidate: second,
      reduction: reason || first.median === null || second.median === null ? null : (first.median - second.median) / first.median, reason };
  };
  const roles = (runs: ObservationRun[]) => [...new Set(runs.map(run => run.role))].sort();
  const modelCondition = (model: string): RoleReason => {
    for (const [prior, next] of pairs) {
      const a = prior.usageRuns.filter(run => run.model === model);
      const b = next.usageRuns.filter(run => run.model === model);
      if (!isDeepStrictEqual(roles(a), roles(b))) return 'different-model-role-mix';
      if (!isDeepStrictEqual(comparisonSettings(a), comparisonSettings(b))) return 'different-metered-settings';
    }
    return null;
  };
  const byModel = Object.fromEntries(tokenModels.filter(model => model !== 'unknown').map(model => [
    model, compareValues(
      pairs.map(([a]) => tokenValue(a, model)),
      pairs.map(([, b]) => tokenValue(b, model)),
      modelCondition(model)),
  ]));
  // 異なるモデルの生トークンを共通の消費率として扱わない。
  const overall = tokenModels.length === 1 && tokenModels[0] !== 'unknown' ? byModel[tokenModels[0]] : null;
  const followupMetrics = ['regressions', 'reopened', 'incorrectDecisions'] as const;
  const burdenMetrics = ['interventions', 'transcriptions'] as const;
  const qualityKnown = (work: ComparisonWork) => work.requiredChecks === 'passed' && work.qualityFollowupMs === followupMs &&
    ([...followupMetrics, ...burdenMetrics, 'severity'] as const).every(key => work[key] !== null);
  const severityRank = { none: 0, minor: 1, major: 2 };
  const failedChecks = works.filter(work => work.requiredChecks === 'failed').length;
  const unresolvedMajor = works.some(hasUnresolvedMajor);
  const followupMatches = (work: ComparisonWork) => work.qualityFollowupMs === followupMs;
  const comparableQuality = pairs.filter(pair => pair.every(followupMatches));
  const observedRegression = (work: ComparisonWork) => (work.regressions ?? 0) > 0 || (work.reopened ?? 0) > 0;
  const regressionsPresent = pairs.some(pair => pair.some(observedRegression));
  const sharedRegression = pairs.some(pair => pair.every(observedRegression));
  const regressionsCompared = comparableQuality.some(([, work]) => observedRegression(work));
  const adverse = pairs.flatMap(pair => {
    const [a, b] = pair;
    if (a.requiredChecks !== 'passed' || b.requiredChecks !== 'passed') return [];
    const increased = (keys: readonly (typeof followupMetrics[number] | typeof burdenMetrics[number])[]) =>
      keys.some(key => a[key] !== null && b[key] !== null && b[key] > a[key]);
    const followed = pair.every(followupMatches);
    const qualityWorsened = followed && (increased(followupMetrics) ||
      (a.severity !== null && b.severity !== null && severityRank[b.severity] > severityRank[a.severity]));
    const clearForCandidate = pair.every(work => work.unresolvedMajor === false ||
      (work.severity !== null && !hasUnresolvedMajor(work)));
    return increased(burdenMetrics) || qualityWorsened
      ? [{ keys: pair.map(work => work.key), followed, clearForCandidate }] : [];
  });
  const adversePairs = adverse.map(entry => entry.keys);
  const candidateEvidence = adverse.find(entry => entry.followed && entry.clearForCandidate)?.keys ?? null;
  const quality = qualityStatus({
    failed: failedChecks > 0, blockingRegression: unresolvedMajor || sharedRegression,
    worsening: isComparable && adverse.some(entry => entry.followed), regressionsCompared,
    maintained: isComparable && pairs.every(pair => pair.every(qualityKnown)),
  });
  return { matched: pairs.length - unmatchedPairs, unmatched: unmatched + 2 * unmatchedPairs, settingsMismatch, overall,
    overallReason: coverageReason ?? overall?.reason ?? (overall ? null : 'no-common-aggregate-unit'),
    byModel, quality, failedChecks, unresolvedMajor, regressionsPresent, sharedRegression,
    adversePairs, adverseEvidence: adversePairs.flat(), candidateEvidence: quality === 'worsened' ? candidateEvidence : null } as const;
}

function qualityStatus({ failed, blockingRegression, worsening, regressionsCompared, maintained }: {
  failed: boolean; blockingRegression: boolean; worsening: boolean; regressionsCompared: boolean; maintained: boolean;
}) {
  if (failed) return 'gate-failed';
  if (blockingRegression) return 'regression-present';
  if (worsening) return 'worsened';
  if (regressionsCompared) return 'regression-present';
  return maintained ? 'maintained' : 'unconfirmed';
}

function hasUnresolvedMajor(work: ReportWork) {
  return work.unresolvedMajor === true || (work.severity === 'major' && work.unresolvedMajor !== false);
}

function matchReferences(reports: TrendReport[]) {
  const worksByMatch = new Map<string, TrendReport[]>();
  for (const report of reports) {
    const { work } = report;
    if (!work.match) continue;
    const members = worksByMatch.get(work.match) ?? [];
    members.push(report);
    worksByMatch.set(work.match, members);
  }
  const reusedMatches = new Set<string>();
  const assignedPlans = new Map<string, SupportedPlan>();
  for (const [match, members] of worksByMatch) {
    if (members.length > 2) reusedMatches.add(match);
    if (members.length !== 2) continue;
    const [{ work: a }, { work: b }] = members;
    if (!a.category || !a.difficulty || a.category !== b.category || a.difficulty !== b.difficulty ||
        a.acceptedTarget !== b.acceptedTarget || !members.every(report => report.lifetime.targetConfirmed)) continue;
    const assigned = supportedPlans.find(([base, candidate]) =>
      (a.arm === base && b.arm === candidate) || (b.arm === base && a.arm === candidate));
    if (assigned) assignedPlans.set(match, assigned);
  }
  return { reusedMatches, assignedPlans };
}

function comparison(works: ComparisonWork[], plan: PlanFields | undefined, inventoryComplete: boolean,
  { reusedMatches, assignedPlans }: ReturnType<typeof matchReferences>) {
  if (plan === undefined) return null;
  const { base, candidate, minPairs, followupMs, inventoryComplete: comparisonInventoryComplete } = plan ?? {};
  const supported = supportedPlans.find(([a, b]) => base === a && candidate === b);
  if (!supported || typeof minPairs !== 'number' || !Number.isSafeInteger(minPairs) || minPairs < 2 ||
      !timestamp(followupMs) || followupMs === 0) {
    throw new Error('invalid comparison plan');
  }
  const named = works.filter(work => {
    const assigned = work.match === null ? undefined : assignedPlans.get(work.match);
    return [base, candidate].includes(work.arm) && (!assigned || (assigned[0] === base && assigned[1] === candidate));
  });
  const unassigned = works.filter(work => work.arm === null && work.match !== null);
  const uncategorized = unassigned.length + named.filter(work => !work.category || !work.difficulty).length;
  const complete = comparisonInventoryComplete ?? inventoryComplete;
  const cohorts = (['product', 'harness'] as const).flatMap(category => classes.flatMap(difficulty => {
    const members = named.filter(work => work.category === category && work.difficulty === difficulty);
    if (!members.length) return [];
    return [{ category, difficulty, ...compareCohort(members, { base: supported[0], candidate: supported[1], minPairs, followupMs },
      complete && !uncategorized, reusedMatches) }];
  }));
  const matched = cohorts.reduce((total, cohort) => total + cohort.matched, 0);
  const unmatched = cohorts.reduce((total, cohort) => total + cohort.unmatched, uncategorized);
  const settingsMismatch = cohorts.reduce((total, cohort) => total + cohort.settingsMismatch, 0);
  const adverseEvidence = cohorts.flatMap(cohort => cohort.adverseEvidence);
  const regressionsPresent = cohorts.some(cohort => cohort.regressionsPresent);
  const sharedRegression = cohorts.some(cohort => cohort.sharedRegression);
  const nominated = [...named, ...unassigned];
  const knownGateFailure = nominated.some(work => work.requiredChecks === 'failed');
  const unresolvedMajor = nominated.some(hasUnresolvedMajor);
  const quality = qualityStatus({
    failed: knownGateFailure, blockingRegression: unresolvedMajor || sharedRegression,
    worsening: cohorts.some(cohort => cohort.quality === 'worsened'),
    regressionsCompared: cohorts.some(cohort => cohort.quality === 'regression-present'),
    maintained: cohorts.length > 0 && cohorts.every(cohort => cohort.quality === 'maintained'),
  });
  return { base: supported[0], candidate: supported[1], matched, unmatched, settingsMismatch,
    unassigned: unassigned.length, reusedMatchCount: reusedMatches.size, quality, cohorts,
    overall: cohorts.length === 1 ? cohorts[0].overall : null,
    overallReason: cohorts.length === 1 ? cohorts[0].overallReason :
      cohorts.length ? 'different-cohorts' : 'insufficient-matched-coverage',
    byModel: cohorts.length === 1 ? cohorts[0].byModel : {},
    unresolvedMajor, regressionsPresent, sharedRegression, adverseEvidence } as const;
}

// 受入日の試行だけでは、それ以前の親の交代や条件の混在を見落とす。
function parentTrendKey({ work, usageRuns }: TrendReport) {
  const parents = usageRuns.filter(run => run.role === 'parent');
  if (!work.complete || !parents.length || parents.some(run => !run.model || !run.effort)) return 'unknown';
  const first = parents[0];
  const speeds = new Set(parents.map(run => run.speed).filter(Boolean));
  if (speeds.size > 1 || parents.some(run => run.model !== first.model || run.effort !== first.effort)) return 'mixed';
  return [first.model, first.effort, parents.every(run => run.speed) ? first.speed : 'unknown'].join('/');
}

function acceptedMetrics(accepted: TrendReport[]) {
  const metric = (select: (report: TrendReport) => Count) => statistics(accepted.map(select));
  const checks = (state: ReportWork['requiredChecks']) => accepted.filter(({ work }) => work.requiredChecks === state).length;
  return {
    acceptedLifetimeTokens: metric(report => report.lifetime.total?.total ?? null),
    elapsedThroughAcceptanceMs: metric(report => report.view.elapsedThroughAcceptanceMs),
    interventions: metric(report => report.work.interventions),
    transcriptions: metric(report => report.work.transcriptions),
    checks: { passed: checks('passed'), failed: checks('failed'), missing: checks(null) },
    // 追跡期間が異なる回帰件数は合算しない。
    followupMs: metric(report => report.work.qualityFollowupMs),
  };
}

// 比較への登録や隔離評価がない実案件に限定する。比較資格・改善候補はここから決めない。
function operationalTrends(reports: TrendReport[], inventoryComplete: boolean) {
  const ordinary = reports.filter(({ work }) => !work.isolated && work.arm === null && work.match === null);
  const groups = new Map<string, { outcomes: Partial<Record<Outcome, number>>; accepted: TrendReport[] }>();
  for (const report of ordinary) {
    const { category, difficulty, outcome } = report.work;
    // 同じ仕事の受入後の追加対応は期間負担にだけ残す。
    if (report.priorAccepted) continue;
    const { effort } = report.work.localReview;
    const key = [category ?? 'unknown', difficulty ?? 'unknown', report.work.reviewMode, effort].join('/');
    if (!groups.has(key)) groups.set(key, { outcomes: {}, accepted: [] });
    const group = registered(groups, key);
    group.outcomes[outcome] = (group.outcomes[outcome] ?? 0) + 1;
    if (report.accepted) group.accepted.push(report);
  }
  const cohorts = [...groups.keys()].sort().map(key => {
    const [category, difficulty, reviewMode, localReviewEffort] = key.split('/');
    const { outcomes, accepted } = registered(groups, key);
    const parents = Map.groupBy(accepted, parentTrendKey);
    return {
      category, difficulty, reviewMode, localReviewEffort, outcomes, ...acceptedMetrics(accepted),
      byParent: Object.fromEntries([...parents.keys()].sort().map(setting => {
        const members = registered(parents, setting);
        return [setting, { ...acceptedMetrics(members), workKeys: members.map(r => r.work.key).sort() }];
      })),
    };
  });
  return { inventoryComplete, cohorts };
}

function periodAcceptance(work: ObservationRecord, period: Period) {
  const { acceptedAt } = work;
  const reported = acceptedAt !== null && acceptedAt < period.end;
  const inWindow = reported && acceptedAt >= period.start;
  const confirmed = reported && work.runs.some(trial => trial.targetId === work.acceptedTarget &&
    trial.state === 'completed' && trial.ended !== null && trial.ended <= acceptedAt);
  const historical = work.outcomeHistory.findLast(([at]) => at < period.end);
  const statusInWindow = !reported && historical !== undefined && historical[0] >= period.start;
  const outcome: Outcome = reported ? (confirmed ? 'accepted' : 'acceptance-unconfirmed') :
    historical?.[1] ?? (work.outcomeHistory.length ? 'unknown' : work.outcome);
  return { inWindow, statusInWindow, confirmed, prior: confirmed && !inWindow, outcome };
}

// 全仕事の原IDを一緒に照合する。試行IDは仕事ごとに再利用されるため、
// 計測器の配列との対応をここで閉じ、正規化済みの試行そのものをキーにする。
function measurementsByRun(works: ObservationRecord[], period: Period) {
  const trials = works.flatMap(work => work.runs.map(run => ({ run, cutoff: work.acceptedAt })));
  const rows = measureTeamUsage(trials.map(t => t.run), period, trials.map(t => t.cutoff));
  return new Map(trials.map(({ run }, i) => [run, rows[i]]));
}

function measured({ originIds, ...row }: Measurement) {
  return { ...row, observationKeys: originIds.map(id => hash('usage-origin', id)).sort() };
}

export function observeTeam(value: unknown) {
  const input: InputFields = fields(value);
  const { schemaVersion, scopeId, records } = input;
  const raw: { start?: unknown; end?: unknown } = fields(input.period);
  if (schemaVersion !== 1 || !digest(scopeId) || !timestamp(raw.start) || !timestamp(raw.end) ||
      raw.start >= raw.end || !list(records)) {
    throw new Error('invalid observation input');
  }
  const period = { start: raw.start, end: raw.end };
  checkInventory(input);
  const byWork = new Map<string, ObservationRecord>();
  for (const record of records) {
    const work = normalizeRecord(record);
    const previous = byWork.get(work.key);
    if (previous && !isDeepStrictEqual(previous, work)) throw new Error('conflicting work records');
    byWork.set(work.key, work);
  }
  const works = [...byWork.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const { inventoryComplete: declared = false, comparison: plan } = input;
  const usage = measurementsByRun(works, period);
  const workReports = works.map(work => {
    const { runs } = work;
    const acceptance = periodAcceptance(work, period);
    const { inWindow: claimedInPeriod, confirmed: targetConfirmed, outcome } = acceptance;
    const accepted = claimedInPeriod && targetConfirmed;
    const entries: Entry[] = [];
    const lifetimeEntries: (UsageEntry & { positive: boolean })[] = [], conditionRuns: ObservationRun[] = [];
    for (const run of runs) {
      const { current, lifetime, positive } = registered(usage, run);
      const finished = run.ended !== null && run.ended >= period.start && run.ended < period.end;
      // 期首ちょうどに終了した前期の試行も、終端と強度の根拠に残す。
      if (current || finished) {
        const interval = observedInterval(run, period);
        const starts = run.started >= period.start;
        entries.push({
          run, finished, interval, starts,
          durationConfirmed: interval !== null && (run.ended !== null || run.observedThrough !== null && run.observedThrough >= period.end),
          ...(current ? { times: phaseTimes(run, period, starts), usage: measured(current) } : { times: null, usage: null }),
        });
      }
      if (!claimedInPeriod) continue;
      // 受入時刻に瞬時完了した試行は実行条件だけに含める。
      if (lifetime || run.ended === work.acceptedAt) conditionRuns.push(run);
      if (lifetime) lifetimeEntries.push({ run, usage: measured(lifetime), positive });
    }
    const started = work.start >= period.start && work.start < period.end;
    const periodRelevant = claimedInPeriod || acceptance.statusInWindow || entries.length > 0 || started;
    const timeBounds = { start: period.end, end: period.start };
    const include = (start: number, end: number) => {
      timeBounds.start = Math.min(timeBounds.start, start);
      timeBounds.end = Math.max(timeBounds.end, end);
    };
    let timeUnconfirmed = false;
    for (const { interval } of entries) {
      if (interval === null) timeUnconfirmed = true;
      else include(...interval);
    }
    if (started) include(work.start, work.start);
    if (accepted && work.acceptedAt !== null) include(work.acceptedAt, work.acceptedAt);
    const activity = entries.filter(entry => entry.usage !== null);
    const trials = activity.map(({ run, times, usage }) => ({
      key: observationTrialKey(work.key, run.id), parent: run.parent === null ? null : observationTrialKey(work.key, run.parent),
      role: run.role, state: run.state, kind: run.kind, target: run.targetId === null ? null : hash(run.targetId),
      started: run.started, ended: run.ended, observedThrough: run.observedThrough, model: run.model, effort: run.effort, speed: run.speed,
      modelEvidence: run.modelEvidence,
      ...times,
      source: run.usage?.source ?? null, rework: run.rework,
      usage,
    }));
    const acceptedUsage = usageTotals(lifetimeEntries, work.complete && targetConfirmed);
    if (!targetConfirmed) acceptedUsage.reasons.push('acceptance-target-unconfirmed');
    const workInventoryComplete = !work.editGap && (declared || work.complete);
    // 受入までの試行には仕事全体の確認が必要。期間の活動には期首の終端も含める。
    const localReview = accepted
      ? localReviewEvidence(work.key, conditionRuns, work.complete)
      : localReviewEvidence(work.key, entries.map(entry => entry.run), workInventoryComplete);
    return {
      view: {
        key: work.key, accepted, acceptedAt: work.acceptedAt, category: work.category, outcome,
        difficulty: work.difficulty, arm: work.arm, reviewMode: work.reviewMode,
        usage: usageTotals(activity, workInventoryComplete),
        elapsedInPeriodMs: !timeUnconfirmed && timeBounds.end >= timeBounds.start ? timeBounds.end - timeBounds.start : null,
        elapsedThroughAcceptanceMs: accepted && work.acceptedAt !== null ? work.acceptedAt - work.start : null,
        stages: stageTotals(entries, workInventoryComplete, ledgerRoles(work.reviewMode)), trials, localReview,
        evidence: {
          interventions: work.interventions, transcriptions: work.transcriptions,
          requiredChecks: work.requiredChecks, followupMs: work.qualityFollowupMs,
          regressions: work.regressions, reopened: work.reopened,
          incorrectDecisions: work.incorrectDecisions, severity: work.severity,
          unresolvedMajor: work.unresolvedMajor,
        },
      },
      accepted, claimedInPeriod, priorAccepted: acceptance.prior, periodRelevant,
      work: { ...work, outcome, localReview },
      lifetime: { ...acceptedUsage, targetConfirmed }, conditionRuns,
      usageRuns: lifetimeEntries.map(entry => entry.run),
      nonzeroUsageRuns: lifetimeEntries.filter(entry => entry.positive).map(entry => entry.run),
      possibleUsageRuns: lifetimeEntries.filter(entry => entry.usage.total?.total !== 0).map(entry => entry.run),
      entries, activity,
    };
  });
  const visibleReports = workReports.filter(report => report.periodRelevant);
  // 旧入力だけなら期間に該当する仕事がなくても既存の集計欄を維持する。
  const includeChecks = works.every(work => work.reviewMode === 'four-source') ||
    visibleReports.some(r => r.work.reviewMode === 'four-source');
  const periodRoles = ledgerRoles(includeChecks ? 'four-source' : 'two-source');
  const comparisonWorks = workReports.filter(report => report.work.start < period.end && !report.priorAccepted);
  // 期間内に見える活動がなくても、以前に開始した仕事は受入後も編集し得る。
  type Report = typeof workReports[number];
  const complete = (reports: Report[]) => declared && !reports.some(({ work }) => work.editGap && work.start < period.end);
  const inventoryComplete = complete(workReports);
  const classified = <T,>(reports: Report[], key: 'category' | 'difficulty' | 'outcome', values: readonly string[],
    summarize: (members: Report[], matching: Report[]) => T) => Object.fromEntries(values.flatMap((value): [string, T][] => {
    const matching = reports.filter(report => (report.work[key] ?? 'unknown') === value);
    const visible = matching.filter(report => report.periodRelevant);
    return visible.length ? [[value, summarize(visible, matching)]] : [];
  }));
  const workload = (members: Report[], confirmed: boolean) => usageTotals(members.flatMap(report => report.activity), confirmed);
  const summary = (members: Report[], matching: Report[]) => ({ works: members.length, periodUsage: workload(members, complete(matching)),
    acceptedLifetimeTokens: statistics(members.filter(report => report.accepted).map(
      report => report.lifetime.total?.total ?? null)) });
  const groups = classified(workReports, 'category', ['product', 'harness', 'unknown'], (members, matching) => ({
    works: members.length, accepted: members.filter(report => report.accepted).length,
    unconfirmedAcceptances: members.filter(report => report.claimedInPeriod && !report.accepted).length,
    byDifficulty: classified(matching, 'difficulty', [...classes, 'unknown'], summary),
    byOutcome: classified(matching, 'outcome', outcomes, summary),
  }));
  const compared = comparison(comparisonWorks.map(({ work, lifetime, conditionRuns, usageRuns, nonzeroUsageRuns, possibleUsageRuns }) => ({
    ...work, runs: conditionRuns, usageRuns, nonzeroUsageRuns, possibleUsageRuns, lifetime,
  })), plan, declared, matchReferences(workReports));
  const key = hash('team-observation-v1', scopeId, period.start, period.end, input.comparison?.base ?? null,
    input.comparison?.candidate ?? null);
  const candidateEvidence = compared?.quality === 'worsened'
    ? compared.cohorts.find(cohort => cohort.candidateEvidence !== null)?.candidateEvidence ?? null : null;
  const candidates = compared && candidateEvidence ? retrospective([{
    cause: 'matched-cohort-quality-worsened', impact: '比較対象で品質または本人負担が悪化',
    unresolvedMajor: compared.unresolvedMajor,
    evidence: [key, ...candidateEvidence], proposal: '悪化した仕事の判定と担当変更を照合する',
    measure: '同条件の受入・追跡と本人の介入・転記',
  }]) : [];
  return {
    schemaVersion: 1 as const, key, scope: hash(scopeId), period: { start: period.start, end: period.end }, groups,
    usage: workload(workReports, inventoryComplete),
    stages: stageTotals(workReports.flatMap(report => report.entries), inventoryComplete, periodRoles),
    works: visibleReports.map(report => ({ ...report.view, acceptedLifetimeUsage: report.claimedInPeriod ? report.lifetime : null })),
    trends: operationalTrends(visibleReports, inventoryComplete),
    comparison: compared, candidate: candidateEvidence && candidates[0] ? { ...candidates[0],
      key: hash('improvement-candidate-v1', candidates[0].cause, ...candidateEvidence),
    } : null,
  };
}
