import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ledgerRoles, retrospective, reviewModeOf, validId } from './work.mjs';
import { digest } from './work-trials.mjs';
import { measureUsage, prepareUsage } from './usage-measurement.mjs';

const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const quantity = value => {
  if (value === undefined || value === null) return null;
  if (!timestamp(value)) throw new Error('invalid numeric observation');
  return value;
};
const allowed = (value, values) => values.includes(value) ? value : null;
const classification = (value, values) => {
  if (value == null) return null;
  if (!values.includes(value)) throw new Error('invalid observation classification');
  return value;
};
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const optionalBoolean = value => value === undefined || typeof value === 'boolean';

// 窓や台帳の欠測で false に上書きする入口でも、元の申告を先に検査する。
export function validateInventory(value, comparison) {
  if (!optionalBoolean(value)) throw new Error('invalid inventory flag');
  if (comparison !== undefined && (!object(comparison) || !optionalBoolean(comparison.inventoryComplete))) {
    throw new Error('invalid comparison plan');
  }
}

export const trialKind = value => allowed(value, ['initial', 'fix', 'infra-retry']);
export const validTrialState = value => ['running', 'completed', 'failed', 'stopped'].includes(value);
const hash = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export function observationWorkKey(project, workId) {
  if (!digest(project) || !validId(workId)) throw new Error('invalid work identity');
  return hash(project, workId);
}
const externalRoles = ['local-review', 'cloud-review', 'ci'];
const classes = ['bounded', 'specified', 'shared-contract', 'unknown-cause'];
const arms = ['A', 'B', 'B63', 'C'];
const supportedPlans = [['A', 'B'], ['B', 'B63'], ['A', 'C'], ['B', 'C']];
const models = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra'];
const counts = ['input', 'cachedInput', 'output', 'reasoning', 'total'];
const nonAiCi = trial => trial.role === 'ci' && trial.ended !== null &&
  trial.usage?.scope === 'exclusive' && trial.usage.complete &&
  trial.usage.mode === 'events' && trial.usage.rows?.length === 0 &&
  measureUsage([trial], null)[0].total?.total === 0;
const outcomes = ['accepted', 'acceptance-unconfirmed', 'failed', 'stopped', 'unaccepted', 'unknown'];
// 比較条件には当時の実測を使う。ローカル以外の独立検査は従来どおり High。
function validCheckSetting(run) {
  if (run.role === 'local-review') return run.model === 'gpt-6.2-sol' && ['high', 'low'].includes(run.effort);
  if (run.role === 'harness-qa' || run.role === 'harness-reviewer') {
    return run.model === 'gpt-6.2-sol' && run.effort === 'high';
  }
  return true;
}

// 強度と根拠を同じ試行集合から一度だけ求める。期間外の時間や利用量は含めない。
function localReviewEvidence(workKey, runs, inventoryComplete) {
  const trials = runs.filter(run => run.role === 'local-review')
    .map(({ id, model, effort }) => ({ key: hash(workKey, id), model, effort }));
  const efforts = new Set(trials.map(trial => trial.effort));
  const effort = !inventoryComplete ? 'unknown' : efforts.size > 1 ? 'mixed' : trials[0]?.effort ?? 'unknown';
  return { inventoryComplete, effort, trials };
}

function sum(values) {
  if (!values.length || values.some(value => value === null)) return null;
  const value = values.reduce((total, value) => total + value, 0);
  return Number.isSafeInteger(value) ? value : null;
}

function sumUsage(rows) {
  if (!rows.length) return null;
  const result = Object.fromEntries(counts.map(key => [key, sum(rows.map(row => row?.[key] ?? null))]));
  return result;
}

export function usageInput(source) {
  if (!object(source)) return null;
  const pickCounts = value => {
    if (!object(value) || counts.slice(0, -1).some(key => value[key] != null && !timestamp(value[key]))) {
      throw new Error('invalid token counts');
    }
    return Object.fromEntries(counts.slice(0, -1).map(key => [key, value[key] ?? null]));
  };
  const completeThrough = source.mode === 'events' ? source.completeThrough : undefined;
  if (completeThrough !== undefined && !timestamp(completeThrough)) throw new Error('invalid coverage endpoint');
  const rows = Array.isArray(source.rows) ? source.rows.map(row => {
    if (!object(row)) return null;
    const id = typeof row.id === 'string' && digest(row.id.toLowerCase()) ? row.id.toLowerCase() : null;
    if (source.mode === 'events') return { id, at: quantity(row.at), counts: pickCounts(row.counts) };
    if (!optionalBoolean(row.sameGeneration)) throw new Error('invalid generation flag');
    return {
      id, from: quantity(row.from), to: quantity(row.to), sameGeneration: row.sameGeneration,
      counterGeneration: row.counterGeneration == null ? null :
        typeof row.counterGeneration === 'string' && digest(row.counterGeneration.toLowerCase())
          ? row.counterGeneration.toLowerCase() : '',
      before: row.before == null ? null : pickCounts(row.before),
      after: row.after == null ? null : pickCounts(row.after),
    };
  }) : null;
  // 完全一致する観測は取り込み順や繰り返しに影響されない。不一致は計測器に渡す。
  const unique = rows && new Map(rows.map(row => [JSON.stringify(row), row]));
  return {
    source: allowed(source.source, ['codex-turn', 'codex-counter', 'approved-record']),
    scope: allowed(source.scope, ['exclusive', 'inclusive', 'unknown']),
    mode: allowed(source.mode, ['events', 'cumulative']),
    complete: source.complete === true, completeThrough, rows: unique && [...unique.keys()].sort().map(key => unique.get(key)),
  };
}

export function modelInput(meta) {
  const verified = meta?.verified;
  if (verified != null && typeof verified !== 'boolean') throw new Error('invalid model verification');
  const confirmed = verified === true && digest(meta.modelEvidence);
  const model = confirmed ? allowed(meta.model, models) : null;
  return {
    model,
    effort: confirmed ? allowed(meta.effort, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) : null,
    speed: confirmed ? allowed(meta.speed, ['standard', 'fast', 'ultrafast']) : null,
  };
}

function run(attempt, meta) {
  const { started, ended = null, state } = attempt;
  if (!validId(attempt.id) || !timestamp(started) || !validTrialState(state) ||
      (state === 'running' ? ended !== null : !timestamp(ended) || ended < started)) {
    throw new Error('invalid trial in work record');
  }
  const recordedTarget = digest(attempt.targetId) ? attempt.targetId : null;
  const suppliedTarget = digest(meta?.targetId) ? meta.targetId : null;
  if (recordedTarget && suppliedTarget && recordedTarget !== suppliedTarget) {
    throw new Error('trial target conflict');
  }
  const targetId = recordedTarget ?? suppliedTarget;
  const observedThrough = quantity(meta?.observedThrough);
  if (observedThrough !== null && (observedThrough < started || (ended !== null && observedThrough > ended))) {
    throw new Error('observation outside trial');
  }
  const activeMs = quantity(meta?.activeMs);
  const waitingMs = quantity(meta?.waitingMs);
  const measuredThrough = observedThrough ?? ended;
  if ((activeMs !== null || waitingMs !== null) &&
      (measuredThrough === null || (activeMs ?? 0) + (waitingMs ?? 0) > measuredThrough - started)) {
    throw new Error('invalid measured phase time');
  }
  const { model, effort, speed } = modelInput(meta);
  const trial = {
    id: attempt.id, role: attempt.role, state, started, ended, observedThrough, activeMs, waitingMs,
    kind: trialKind(attempt.kind),
    targetId,
    parent: meta?.parent ?? null, model, modelEvidence: model ? hash(meta.modelEvidence) : null,
    effort: model ? effort : null, speed: model ? speed : null,
    rework: allowed(meta?.rework, ['same-cause', 'upward', 'parent-takeover', 'reinvestigation', 'extra-check']),
    usage: usageInput(meta?.usage),
  };
  const hasModelRecord = meta && ['verified', 'model', 'modelEvidence', 'effort', 'speed'].some(key => Object.hasOwn(meta, key));
  return { ...trial, confirmedNonAi: !hasModelRecord && nonAiCi(trial) };
}

function outcomeHistory(entries = [], start) {
  if (!Array.isArray(entries)) throw new Error('invalid outcome history');
  const byTime = new Map();
  for (const entry of entries) {
    const outcome = allowed(entry?.outcome, outcomes.slice(2));
    if (!outcome || !timestamp(entry.at) || entry.at < start ||
        (byTime.has(entry.at) && byTime.get(entry.at) !== outcome)) throw new Error('invalid outcome history');
    byTime.set(entry.at, outcome);
  }
  return [...byTime].sort(([left], [right]) => left - right);
}

export function normalizeRecord(record) {
  const { project, work, measurement = {} } = record ?? {};
  const key = observationWorkKey(project, work?.workId);
  if (!timestamp(work.start) ||
      !Array.isArray(work.attempts) || !object(measurement)) {
    throw new Error('invalid work record');
  }
  if (!optionalBoolean(measurement.isolated)) throw new Error('invalid isolation flag');
  if (measurement.match != null && !digest(measurement.match)) throw new Error('invalid comparison reference');
  if (measurement.quality !== undefined && !object(measurement.quality)) throw new Error('invalid quality observation');
  const extras = measurement.attempts ?? [];
  const external = measurement.external ?? [];
  if (!Array.isArray(extras) || !Array.isArray(external) || extras.some(meta => !validId(meta?.id))) {
    throw new Error('invalid measurement trials');
  }

  const metaById = new Map(extras.map(meta => [meta.id, meta]));
  const ledgerIds = new Set(work.attempts.map(attempt => attempt?.id));
  if (metaById.size !== extras.length || extras.some(meta => !ledgerIds.has(meta.id))) {
    throw new Error('unmatched measurement trial');
  }
  const reviewMode = reviewModeOf(work);
  const roles = ledgerRoles(reviewMode);
  const runs = work.attempts.map(attempt => {
    if (!roles.includes(attempt?.role)) throw new Error('invalid ledger role');
    return run(attempt, metaById.get(attempt.id));
  });
  for (const attempt of external) {
    if (!externalRoles.includes(attempt?.role)) throw new Error('invalid external role');
    runs.push(run(attempt, attempt));
  }
  const ids = new Map(runs.map(trial => [trial.id, trial]));
  if (ids.size !== runs.length) throw new Error('duplicate trial id');
  const checked = new Set();
  for (const trial of runs) {
    const visited = new Set();
    let ancestor = trial.id;
    while (ancestor !== null && !checked.has(ancestor)) {
      if (visited.has(ancestor) || !ids.has(ancestor)) throw new Error('invalid trial ancestry');
      visited.add(ancestor);
      ancestor = ids.get(ancestor).parent;
    }
    for (const id of visited) checked.add(id);
  }
  const acceptedAt = quantity(measurement.acceptedAt);
  if ((acceptedAt !== null && (acceptedAt < work.start || !digest(measurement.acceptedTarget))) ||
      runs.some(trial => trial.started < work.start)) {
    throw new Error('invalid work timing or acceptance');
  }
  return {
    key, start: work.start, reviewMode, modeRecorded: Object.hasOwn(work, 'reviewMode'),
    category: classification(measurement.category, ['product', 'harness']),
    difficulty: classification(measurement.difficulty, classes),
    acceptedAt, acceptedTarget: acceptedAt === null ? null : measurement.acceptedTarget,
    // 旧 records は網羅欄が不明でも実測を残す。新しく投影する申告は入口で検査する。
    complete: measurement.inventoryComplete === true,
    outcome: classification(measurement.outcome, outcomes.slice(2)) ?? 'unknown',
    outcomeHistory: outcomeHistory(measurement.outcomeHistory, work.start),
    arm: classification(measurement.arm, arms),
    match: measurement.match ?? null, isolated: measurement.isolated === true,
    interventions: quantity(measurement.interventions), transcriptions: quantity(measurement.transcriptions),
    requiredChecks: classification(measurement.quality?.requiredChecks, ['passed', 'failed']),
    qualityFollowupMs: quantity(measurement.quality?.followupMs),
    regressions: quantity(measurement.quality?.regressions),
    reopened: quantity(measurement.quality?.reopened),
    incorrectDecisions: quantity(measurement.quality?.incorrectDecisions),
    severity: classification(measurement.quality?.severity, ['none', 'minor', 'major']),
    unresolvedMajor: classification(measurement.quality?.unresolvedMajor, [true, false]),
    runs: runs.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  };
}

function inPeriod(run, period) {
  return run.started < period.end &&
    (run.ended === null || (run.ended === run.started ? run.ended >= period.start : run.ended > period.start));
}

function observedInterval(trial, period) {
  const last = trial.ended ?? trial.observedThrough;
  if (last === null || (trial.ended === null && last <= period.start)) return null;
  return [Math.max(trial.started, period.start), Math.min(last, period.end)];
}

function phaseTimes(trial, period) {
  const last = trial.observedThrough ?? trial.ended;
  const inWindow = last !== null && trial.started >= period.start && last <= period.end;
  const phaseCoverageComplete = inWindow && last >= Math.min(trial.ended ?? period.end, period.end);
  return { activeMs: inWindow ? trial.activeMs : null, waitingMs: inWindow ? trial.waitingMs : null, phaseCoverageComplete };
}

function stageTotals(entries, period, inventoryComplete, roles) {
  return Object.fromEntries([...roles, ...externalRoles].map(role => {
    const phase = entries.filter(entry => entry.role === role);
    const trials = phase.filter(trial => inPeriod(trial, period));
    const finishedInPeriod = trial => trial.ended !== null && trial.ended >= period.start && trial.ended < period.end;
    const times = trials.map(trial => phaseTimes(trial, period));
    const active = times.map(trial => trial.activeMs);
    const waiting = times.map(trial => trial.waitingMs);
    const observedActive = active.filter(value => value !== null);
    const observedWaiting = waiting.filter(value => value !== null);
    const activeMissing = times.filter(trial => !trial.phaseCoverageComplete || trial.activeMs === null).length;
    const waitingMissing = times.filter(trial => !trial.phaseCoverageComplete || trial.waitingMs === null).length;
    const intervals = trials.map(trial => observedInterval(trial, period));
    const elapsed = intervals.map(bounds => bounds ? bounds[1] - bounds[0] : null);
    const durationUnconfirmed = trials.filter((trial, index) =>
      intervals[index] === null || (trial.ended === null && trial.observedThrough < period.end)).length;
    const completeTotal = (values, missing) => {
      if (!inventoryComplete || missing) return null;
      return values.length === 0 ? 0 : sum(values);
    };
    return [role, {
      inventoryComplete,
      starts: trials.filter(trial => trial.started >= period.start).length,
      startedOrCarried: trials.filter((trial, index) => trial.started >= period.start || intervals[index]).length,
      durationUnconfirmed,
      failed: phase.filter(trial => trial.state === 'failed' && finishedInPeriod(trial)).length,
      stopped: phase.filter(trial => trial.state === 'stopped' && finishedInPeriod(trial)).length,
      elapsedInPeriodMs: completeTotal(elapsed, durationUnconfirmed),
      elapsedObservedMs: sum(elapsed.filter(value => value !== null)),
      activeMs: completeTotal(active, activeMissing),
      activeObservedMs: sum(observedActive), activeMissing,
      waitingMs: completeTotal(waiting, waitingMissing),
      waitingObservedMs: sum(observedWaiting), waitingMissing,
    }];
  }));
}

function observedUsage(rows) {
  const observed = rows.filter(row => row.observed);
  return {
    observed: sumUsage(observed.map(row => row.observed)),
    observationKeys: [...new Set(observed.flatMap(row => row.observationKeys))].sort(),
  };
}

function modelTotals(entries, measurements, complete) {
  const groups = new Map();
  entries.forEach((run, index) => {
    const model = run.confirmedNonAi ? 'non-ai-ci' : run.model ?? 'unknown';
    const group = groups.get(model) ?? { rows: [], missingTarget: false };
    if (run.targetId === null) group.missingTarget = true;
    else group.rows.push(measurements[index]);
    groups.set(model, group);
  });
  return Object.fromEntries([...groups.keys()].sort().map(model => {
    const { rows, missingTarget } = groups.get(model);
    return [model, {
      ...observedUsage(rows),
      total: complete && !missingTarget && rows.every(row => row.total) ? sumUsage(rows.map(row => row.total)) : null,
    }];
  }));
}

function usageTotals(runs, rows, complete) {
  if (complete && !rows.length) {
    const empty = Object.fromEntries(counts.map(field => [field, 0]));
    return { observed: empty, total: empty, observationKeys: [], reasons: [], byModel: {},
      unattributed: { trials: 0, ...observedUsage([]) } };
  }
  const located = rows.filter((_, index) => runs[index].targetId !== null);
  const unlocated = rows.filter((_, index) => runs[index].targetId === null);
  const combined = complete && unlocated.length === 0 && rows.every(row => row.total) ? sumUsage(rows.map(row => row.total)) : null;
  const total = combined?.total != null ? combined : null;
  const reasons = new Set(rows.flatMap(row => row.reasons));
  if (!complete) reasons.add('inventory-unconfirmed');
  if (!rows.length) reasons.add('no-trials');
  if (unlocated.length) reasons.add('target-unconfirmed');
  if (rows.length && complete && !unlocated.length && rows.every(row => row.total) && !total) reasons.add('total-overflow');
  return { ...observedUsage(located), total, reasons: [...reasons].sort(), byModel: modelTotals(runs, rows, complete),
    unattributed: { trials: unlocated.length, ...observedUsage(unlocated) } };
}

function statistics(values) {
  const sorted = values.filter(value => value !== null).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : sorted[middle - 1] / 2 + sorted[middle] / 2;
  return { measured: sorted.length, missing: values.length - sorted.length,
    min: sorted.at(0) ?? null, median: sorted.length ? median : null, max: sorted.at(-1) ?? null };
}

const astraDelegate = run => ['worker', 'explorer'].includes(run.role) && run.model?.endsWith('-astra');

function verifiedConditions(work, needsAstra) {
  if (!work.complete || work.runs.some(run => run.targetId === null)) return null;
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

function comparisonSettings(runs) {
  const settings = runs.filter(run => !run.confirmedNonAi).map(run => {
    const model = run.role === 'parent' ? 'parent' : astraDelegate(run) ? 'astra' : run.model;
    const effort = run.role === 'parent' ? 'parent' : run.effort;
    return [run.role, model, effort, run.speed].join('/');
  });
  return [...new Set(settings)].sort();
}

function observedSettingsDiffer(prior, next) {
  if (prior.lifetime.total?.total === 0 || next.lifetime.total?.total === 0) return false;
  const knownPrior = comparisonSettings(prior.nonzeroUsageRuns);
  const knownNext = comparisonSettings(next.nonzeroUsageRuns);
  const possiblePrior = new Set(comparisonSettings(prior.possibleUsageRuns));
  const possibleNext = new Set(comparisonSettings(next.possibleUsageRuns));
  return knownPrior.some(setting => !possibleNext.has(setting)) ||
    knownNext.some(setting => !possiblePrior.has(setting));
}

// 速度や別の試行が欠けても実測済みの強度差は分かる。試行なしは一覧の確認が必要。
function localSettingsDiffer(left, right) {
  const trials = [...left.trials, ...right.trials];
  const known = new Set(trials.map(trial => trial.effort).filter(effort => effort !== null));
  return known.size > 1 || (trials.length > 0 &&
    [left, right].some(side => side.inventoryComplete && side.trials.length === 0));
}

function compareCohort(works, plan, inventoryComplete, reusedMatches) {
  const { base, candidate, minPairs, followupMs } = plan;
  const groups = new Map();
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
  const pairs = [];
  let conditionsUnconfirmed = 0;
  let unmatchedPairs = 0;
  let settingsMismatch = 0;
  const localEfforts = new Set();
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
  const tokenValue = (work, model) => work.lifetime.byModel[model]?.total?.total ?? null;
  const tokenModels = [...new Set(pairs.flat().flatMap(work => Object.keys(work.lifetime.byModel)))]
    .filter(model => model !== 'non-ai-ci').sort();
  // 組の中で方式が揃っていても、異なる検査条件の組を合わせて最低組数を満たさない。
  const modes = new Set(works.map(work => work.reviewMode));
  const coverageReason = !inventoryComplete || unmatched > 0 || conditionsUnconfirmed > 0 || pairs.length < minPairs
    ? 'insufficient-matched-coverage' : (settingsMismatch > 0 || localEfforts.size > 1) ? 'different-metered-settings'
      : modes.size > 1 ? 'different-review-modes' : null;
  const isComparable = coverageReason === null;
  const completeUsage = pairs.every(pair => pair.every(work => work.lifetime.total !== null));
  const compareValues = (left, right, roleReason) => {
    const first = statistics(left);
    const second = statistics(right);
    let reason = coverageReason;
    if (reason === null) {
      if (!completeUsage || first.missing || second.missing) reason = 'missing-comparable-usage';
      else if (roleReason) reason = roleReason;
      else if (first.median === 0) reason = 'zero-baseline';
    }
    return { base: first, candidate: second,
      reduction: reason ? null : (first.median - second.median) / first.median, reason };
  };
  const roles = runs => [...new Set(runs.map(run => run.role))].sort();
  const modelCondition = model => {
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
  const followupMetrics = ['regressions', 'reopened', 'incorrectDecisions'];
  const burdenMetrics = ['interventions', 'transcriptions'];
  const qualityKnown = work => work.requiredChecks === 'passed' && work.qualityFollowupMs === followupMs &&
    [...followupMetrics, ...burdenMetrics, 'severity'].every(key => work[key] !== null);
  const severityRank = { none: 0, minor: 1, major: 2 };
  const failedChecks = works.filter(work => work.requiredChecks === 'failed').length;
  const unresolvedMajor = works.some(hasUnresolvedMajor);
  const followupMatches = work => work.qualityFollowupMs === followupMs;
  const comparableQuality = pairs.filter(pair => pair.every(followupMatches));
  const observedRegression = work => work.regressions > 0 || work.reopened > 0;
  const regressionsPresent = pairs.some(pair => pair.some(observedRegression));
  const sharedRegression = pairs.some(pair => pair.every(observedRegression));
  const regressionsCompared = comparableQuality.some(([, work]) => observedRegression(work));
  const adverse = pairs.flatMap(pair => {
    const [a, b] = pair;
    if (a.requiredChecks !== 'passed' || b.requiredChecks !== 'passed') return [];
    const increased = keys => keys.some(key => a[key] !== null && b[key] !== null && b[key] > a[key]);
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
    adversePairs, adverseEvidence: adversePairs.flat(), candidateEvidence: quality === 'worsened' ? candidateEvidence : null };
}

function qualityStatus({ failed, blockingRegression, worsening, regressionsCompared, maintained }) {
  if (failed) return 'gate-failed';
  if (blockingRegression) return 'regression-present';
  if (worsening) return 'worsened';
  if (regressionsCompared) return 'regression-present';
  return maintained ? 'maintained' : 'unconfirmed';
}

function hasUnresolvedMajor(work) {
  return work.unresolvedMajor === true || (work.severity === 'major' && work.unresolvedMajor !== false);
}

function matchReferences(reports) {
  const worksByMatch = new Map();
  for (const report of reports) {
    const { work } = report;
    if (!work.match) continue;
    const members = worksByMatch.get(work.match) ?? [];
    members.push(report);
    worksByMatch.set(work.match, members);
  }
  const reusedMatches = new Set();
  const assignedPlans = new Map();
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

function comparison(works, plan, inventoryComplete, { reusedMatches, assignedPlans }) {
  if (plan === undefined) return null;
  const { base, candidate, minPairs, followupMs, inventoryComplete: comparisonInventoryComplete } = plan ?? {};
  if (!supportedPlans.some(([a, b]) => base === a && candidate === b) ||
      !Number.isSafeInteger(minPairs) || minPairs < 2 || !timestamp(followupMs) || followupMs === 0) {
    throw new Error('invalid comparison plan');
  }
  const named = works.filter(work => {
    const assigned = assignedPlans.get(work.match);
    return [base, candidate].includes(work.arm) && (!assigned || (assigned[0] === base && assigned[1] === candidate));
  });
  const unassigned = works.filter(work => work.arm === null && work.match !== null);
  const uncategorized = unassigned.length + named.filter(work => !work.category || !work.difficulty).length;
  const complete = comparisonInventoryComplete ?? inventoryComplete;
  const cohorts = ['product', 'harness'].flatMap(category => classes.flatMap(difficulty => {
    const members = named.filter(work => work.category === category && work.difficulty === difficulty);
    if (!members.length) return [];
    return [{ category, difficulty, ...compareCohort(members, plan, complete && !uncategorized, reusedMatches) }];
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
  return { base, candidate, matched, unmatched, settingsMismatch, unassigned: unassigned.length, reusedMatchCount: reusedMatches.size, quality, cohorts,
    overall: cohorts.length === 1 ? cohorts[0].overall : null,
    overallReason: cohorts.length === 1 ? cohorts[0].overallReason :
      cohorts.length ? 'different-cohorts' : 'insufficient-matched-coverage',
    byModel: cohorts.length === 1 ? cohorts[0].byModel : {},
    unresolvedMajor, regressionsPresent, sharedRegression, adverseEvidence };
}

// 受入日の試行だけでは、それ以前の親の交代や条件の混在を見落とす。
function parentTrendKey({ work, usageRuns }) {
  const parents = usageRuns.filter(run => run.role === 'parent');
  if (!work.complete || !parents.length || parents.some(run => !run.model || !run.effort)) return 'unknown';
  const first = parents[0];
  const speeds = new Set(parents.map(run => run.speed).filter(Boolean));
  if (speeds.size > 1 || parents.some(run => run.model !== first.model || run.effort !== first.effort)) return 'mixed';
  return [first.model, first.effort, parents.every(run => run.speed) ? first.speed : 'unknown'].join('/');
}

function acceptedMetrics(accepted) {
  const metric = select => statistics(accepted.map(select));
  const checks = state => accepted.filter(({ work }) => work.requiredChecks === state).length;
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
function operationalTrends(reports, inventoryComplete) {
  const ordinary = reports.filter(({ work }) => !work.isolated && work.arm === null && work.match === null);
  const groups = new Map();
  for (const report of ordinary) {
    const { category, difficulty, outcome } = report.work;
    // 同じ仕事の受入後の追加対応は期間負担にだけ残す。
    if (report.priorAccepted) continue;
    const { effort } = report.work.localReview;
    const key = [category ?? 'unknown', difficulty ?? 'unknown', report.work.reviewMode, effort].join('/');
    if (!groups.has(key)) groups.set(key, { outcomes: {}, accepted: [] });
    const group = groups.get(key);
    group.outcomes[outcome] = (group.outcomes[outcome] ?? 0) + 1;
    if (report.accepted) group.accepted.push(report);
  }
  const cohorts = [...groups.keys()].sort().map(key => {
    const [category, difficulty, reviewMode, localReviewEffort] = key.split('/');
    const { outcomes, accepted } = groups.get(key);
    const parents = Map.groupBy(accepted, parentTrendKey);
    return {
      category, difficulty, reviewMode, localReviewEffort, outcomes, ...acceptedMetrics(accepted),
      byParent: Object.fromEntries([...parents.keys()].sort().map(setting => {
        const members = parents.get(setting);
        return [setting, { ...acceptedMetrics(members), workKeys: members.map(r => r.work.key).sort() }];
      })),
    };
  });
  return { inventoryComplete, cohorts };
}

function periodAcceptance(work, period) {
  const reported = work.acceptedAt !== null && work.acceptedAt < period.end;
  const inWindow = reported && work.acceptedAt >= period.start;
  const confirmed = reported && work.runs.some(trial => trial.targetId === work.acceptedTarget &&
    trial.state === 'completed' && trial.ended <= work.acceptedAt);
  const historical = work.outcomeHistory.findLast(([at]) => at < period.end);
  const statusInWindow = !reported && historical?.[0] >= period.start;
  const outcome = reported ? (confirmed ? 'accepted' : 'acceptance-unconfirmed') :
    historical?.[1] ?? (work.outcomeHistory.length ? 'unknown' : work.outcome);
  return { inWindow, statusInWindow, confirmed, prior: confirmed && !inWindow, outcome };
}

export function observeTeam(input) {
  const { schemaVersion, scopeId, period, records, inventoryComplete = false } = input ?? {};
  if (schemaVersion !== 1 || !digest(scopeId) || !timestamp(period?.start) || !timestamp(period?.end) ||
      period.start >= period.end || !Array.isArray(records)) {
    throw new Error('invalid observation input');
  }
  validateInventory(inventoryComplete, input.comparison);
  const byWork = new Map();
  for (const record of records) {
    const work = normalizeRecord(record);
    const previous = byWork.get(work.key);
    if (previous && !isDeepStrictEqual(previous, work)) throw new Error('conflicting work records');
    byWork.set(work.key, work);
  }
  const works = [...byWork.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const all = works.flatMap(work => work.runs);
  const usage = prepareUsage(all);
  const measured = rows => rows.map(({ originIds, ...row }) => ({
    ...row, observed: row.events === 0 && row.total === null ? null : row.observed,
    observationKeys: originIds.map(id => hash('usage-origin', id)).sort(),
  }));
  const cutoffByRun = works.flatMap(work => work.runs.map(() => work.acceptedAt));
  const { rows: lifetimeUsage, positiveRunIndices } = usage.measureWithEvidence(null, cutoffByRun);
  const lifetime = measured(lifetimeUsage);
  const window = measured(usage.measure(period));
  let index = 0;
  const workReports = works.map(work => {
    const { runs } = work;
    const acceptance = periodAcceptance(work, period);
    const { inWindow: claimedInPeriod, confirmed: targetConfirmed, outcome } = acceptance;
    const accepted = claimedInPeriod && targetConfirmed;
    const windowRuns = [], windowRows = [];
    const acceptedRuns = [], acceptedRows = [], conditionRuns = [], nonzeroUsageRuns = [];
    // 全仕事を通した準備順で両方の計測行を引く。期間外の試行も位置を占める。
    for (const trial of runs) {
      const position = index++;
      if (inPeriod(trial, period)) {
        windowRuns.push(trial);
        windowRows.push(window[position]);
      }
      if (!claimedInPeriod) continue;
      // 受入時刻に瞬時完了した試行は実行条件だけに含める。
      const beforeAcceptance = trial.started < work.acceptedAt;
      if (beforeAcceptance || trial.ended === work.acceptedAt) conditionRuns.push(trial);
      if (beforeAcceptance) {
        acceptedRuns.push(trial);
        acceptedRows.push(lifetime[position]);
        if (positiveRunIndices.has(position)) nonzeroUsageRuns.push(trial);
      }
    }
    const endedAtPeriodStart = runs.some(trial => trial.ended === period.start);
    const periodRelevant = claimedInPeriod || acceptance.statusInWindow || windowRuns.length > 0 || endedAtPeriodStart ||
      (work.start >= period.start && work.start < period.end);
    const timeBounds = { start: period.end, end: period.start };
    const include = (start, end) => {
      timeBounds.start = Math.min(timeBounds.start, Math.max(start, period.start));
      timeBounds.end = Math.max(timeBounds.end, Math.min(end, period.end));
    };
    let timeUnconfirmed = false;
    for (const trial of windowRuns) {
      const interval = observedInterval(trial, period);
      if (interval === null) timeUnconfirmed = true;
      else include(...interval);
    }
    if (endedAtPeriodStart) include(period.start, period.start);
    if (work.start >= period.start && work.start < period.end) include(work.start, work.start);
    if (accepted) include(work.acceptedAt, work.acceptedAt);
    const trials = windowRuns.map((run, index) => ({
      key: hash(work.key, run.id), parent: run.parent === null ? null : hash(work.key, run.parent),
      role: run.role, state: run.state, kind: run.kind, target: run.targetId === null ? null : hash(run.targetId),
      started: run.started, ended: run.ended, observedThrough: run.observedThrough, model: run.model, effort: run.effort, speed: run.speed,
      modelEvidence: run.modelEvidence,
      ...phaseTimes(run, period),
      source: run.usage?.source ?? null, rework: run.rework,
      usage: windowRows[index],
    }));
    const acceptedUsage = usageTotals(acceptedRuns, acceptedRows, work.complete && targetConfirmed);
    if (!targetConfirmed) acceptedUsage.reasons.push('acceptance-target-unconfirmed');
    const workInventoryComplete = inventoryComplete || work.complete;
    // 受入までの試行には仕事全体の確認が必要。期間の活動には期首の終端も含める。
    const localReview = accepted
      ? localReviewEvidence(work.key, conditionRuns, work.complete)
      : localReviewEvidence(work.key, runs.filter(t => inPeriod(t, period) || t.ended === period.start), workInventoryComplete);
    return {
      view: {
        key: work.key, accepted, acceptedAt: work.acceptedAt, category: work.category, outcome,
        difficulty: work.difficulty, arm: work.arm, reviewMode: work.reviewMode,
        usage: usageTotals(windowRuns, windowRows, workInventoryComplete),
        elapsedInPeriodMs: !timeUnconfirmed && timeBounds.end >= timeBounds.start ? timeBounds.end - timeBounds.start : null,
        elapsedThroughAcceptanceMs: accepted ? work.acceptedAt - work.start : null,
        stages: stageTotals(runs, period, workInventoryComplete, ledgerRoles(work.reviewMode)), trials, localReview,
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
      lifetime: { ...acceptedUsage, targetConfirmed }, conditionRuns, usageRuns: acceptedRuns,
      nonzeroUsageRuns,
      possibleUsageRuns: acceptedRuns.filter((_, index) => acceptedRows[index].total?.total !== 0),
      windowRuns, windowRows,
    };
  });
  const visibleReports = workReports.filter(report => report.periodRelevant);
  // 旧入力だけなら期間に該当する仕事がなくても既存の集計欄を維持する。
  const includeChecks = works.every(work => work.reviewMode === 'four-source') ||
    visibleReports.some(r => r.work.reviewMode === 'four-source');
  const periodRoles = ledgerRoles(includeChecks ? 'four-source' : 'two-source');
  const comparisonWorks = workReports.filter(report => report.work.start < period.end && !report.priorAccepted);
  const classified = (members, key, values, summarize) => Object.fromEntries(values.flatMap(value => {
    const matching = members.filter(report => (report.work[key] ?? 'unknown') === value);
    return matching.length ? [[value, summarize(matching)]] : [];
  }));
  const workload = members => usageTotals(members.flatMap(report => report.windowRuns),
    members.flatMap(report => report.windowRows), inventoryComplete);
  const summary = members => ({ works: members.length, periodUsage: workload(members),
    acceptedLifetimeTokens: statistics(members.filter(report => report.accepted).map(
      report => report.lifetime.total?.total ?? null)) });
  const groups = classified(visibleReports, 'category', ['product', 'harness', 'unknown'], members => ({
    works: members.length, accepted: members.filter(report => report.accepted).length,
    unconfirmedAcceptances: members.filter(report => report.claimedInPeriod && !report.accepted).length,
    byDifficulty: classified(members, 'difficulty', [...classes, 'unknown'], summary),
    byOutcome: classified(members, 'outcome', outcomes, summary),
  }));
  const compared = comparison(comparisonWorks.map(({ work, lifetime, conditionRuns, usageRuns, nonzeroUsageRuns, possibleUsageRuns }) => ({
    ...work, runs: conditionRuns, usageRuns, nonzeroUsageRuns, possibleUsageRuns, lifetime,
  })), input.comparison, inventoryComplete, matchReferences(workReports));
  const key = hash('team-observation-v1', scopeId, period.start, period.end, input.comparison?.base ?? null,
    input.comparison?.candidate ?? null);
  const candidateEvidence = compared?.quality === 'worsened'
    ? compared.cohorts.find(cohort => cohort.candidateEvidence !== null)?.candidateEvidence ?? null : null;
  const candidates = candidateEvidence ? retrospective([{
    cause: 'matched-cohort-quality-worsened', impact: '比較対象で品質または本人負担が悪化',
    unresolvedMajor: compared.unresolvedMajor,
    evidence: [key, ...candidateEvidence], proposal: '悪化した仕事の判定と担当変更を照合する',
    measure: '同条件の受入・追跡と本人の介入・転記',
  }]) : [];
  return {
    schemaVersion: 1, key, scope: hash(scopeId), period: { start: period.start, end: period.end }, groups,
    usage: workload(workReports),
    stages: stageTotals(all, period, inventoryComplete, periodRoles),
    works: visibleReports.map(report => ({ ...report.view, acceptedLifetimeUsage: report.claimedInPeriod ? report.lifetime : null })),
    trends: operationalTrends(visibleReports, inventoryComplete),
    comparison: compared, candidate: candidates[0] ? { ...candidates[0],
      key: hash('improvement-candidate-v1', candidates[0].cause, ...candidateEvidence),
    } : null,
  };
}
