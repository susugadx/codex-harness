import { createHash } from 'node:crypto';
import { ledgerRoles, reviewModeOf, validId } from './work.mjs';
import { digest, validStart } from './work-trials.mjs';
import { measureUsage } from './usage-measurement.mjs';

export const timestamp = value => Number.isSafeInteger(value) && value >= 0;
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

// 台帳不在と外部試行の窓欠測で共通。検査済みの申告だけを上書きし、比較の未指定を保つ。
export function incompleteInventory(comparison) {
  return comparison === undefined ? { inventoryComplete: false } :
    { inventoryComplete: false, comparison: { ...comparison, inventoryComplete: false } };
}

export const trialKind = value => allowed(value, ['initial', 'fix', 'infra-retry']);
export const validTrialState = value => ['running', 'completed', 'failed', 'stopped'].includes(value);
export const hash = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export function observationWorkKey(project, workId) {
  if (!digest(project) || !validId(workId)) throw new Error('invalid work identity');
  return hash(project, workId);
}
// 保存する担当ターン、明細、親参照、強度の根拠を同じ仕事内の試行に結ぶ。
export const observationTrialKey = (work, id) => hash(work, id);

export const externalRoles = Object.freeze(['local-review', 'cloud-review', 'ci']);
export const classes = Object.freeze(['bounded', 'specified', 'shared-contract', 'unknown-cause']);
const arms = ['A', 'B', 'B63', 'C'];
const models = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra'];
const inputCounts = ['input', 'cachedInput', 'output', 'reasoning'];
export const counts = Object.freeze([...inputCounts, 'total']);
const nonAiCi = trial => trial.role === 'ci' && trial.ended !== null &&
  trial.usage?.scope === 'exclusive' && trial.usage.complete &&
  trial.usage.mode === 'events' && trial.usage.rows?.length === 0 &&
  measureUsage([trial], null)[0].total?.total === 0;
export const outcomes = Object.freeze(['accepted', 'acceptance-unconfirmed', 'failed', 'stopped', 'unaccepted', 'unknown']);

// 旧記録も予約の欠測が判明したら未確認。作業がなかったとの確認は別に受け取る。
function hasReservation(work) {
  const projected = ['reserved', 'legacy-reserved'].includes(work.editTracking);
  return work.attempts.some(a => (a.role === 'parent' || a.role === 'worker') &&
    (Array.isArray(a.writes) ? a.writes.length > 0 : projected));
}

export function missingEdits(work, { editCoverage }) {
  if (editCoverage === undefined) return Object.hasOwn(work, 'editBase') ||
    (Object.hasOwn(work, 'editTracking') && work.editTracking !== 'legacy-reserved');
  if (editCoverage === 'unchanged') return false;
  if (editCoverage === 'missing') return true;
  if (editCoverage !== 'complete') throw new Error('invalid edit coverage');
  return !hasReservation(work);
}

// 呼び出し側で readLedger の直後、標準入力に渡す前にも使える。
// 実行担当名、所有パス、依存関係、自由記述などは観測に渡さない。
export function projectLedger(work) {
  if (work === null) return null;
  const { workId, start, attempts } = work;
  const reviewMode = reviewModeOf(work);
  if (!validId(workId) || !validStart(reviewMode, start) || !Array.isArray(attempts)) throw new Error('invalid ledger');
  const roles = ledgerRoles(reviewMode);
  const marker = Object.hasOwn(work, 'reviewMode') ? { reviewMode } : {};
  if (Object.hasOwn(work, 'editBase') || ['reserved', 'none'].includes(work.editTracking))
    marker.editTracking = hasReservation(work) ? 'reserved' : 'none';
  else if (hasReservation(work)) marker.editTracking = 'legacy-reserved';
  return { workId, start, ...marker, attempts: attempts.map(({ id, role, kind, state, started, ended, targetId }) => {
    if (!validId(id) || !roles.includes(role) ||
        (kind != null && trialKind(kind) === null) ||
        !validTrialState(state) ||
        !Number.isSafeInteger(started) || (ended != null && !Number.isSafeInteger(ended))) {
      throw new Error('invalid ledger trial');
    }
    // 従来の観測と同じく、未確認の対象値は渡さず照合済みの追補を使う。
    const trial = { id, role, kind, state, started, ended };
    if (digest(targetId)) trial.targetId = targetId;
    return trial;
  }) };
}

export function usageInput(source) {
  if (!object(source)) return null;
  const pickCounts = value => {
    if (!object(value) || inputCounts.some(key => value[key] != null && !timestamp(value[key]))) {
      throw new Error('invalid token counts');
    }
    return Object.fromEntries(inputCounts.map(key => [key, value[key] ?? null]));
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
  const editGap = missingEdits(work, measurement);
  return {
    ...(editGap && { editGap }),
    key, start: work.start, reviewMode, modeRecorded: Object.hasOwn(work, 'reviewMode'),
    category: classification(measurement.category, ['product', 'harness']),
    difficulty: classification(measurement.difficulty, classes),
    acceptedAt, acceptedTarget: acceptedAt === null ? null : measurement.acceptedTarget,
    // 旧 records は網羅欄が不明でも実測を残す。新しく投影する申告は入口で検査する。
    complete: !editGap && measurement.inventoryComplete === true,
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
