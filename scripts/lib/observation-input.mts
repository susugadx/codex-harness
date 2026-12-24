import { createHash } from 'node:crypto';
import { reviewModeOf, type LedgerFields } from './work.mjs';
import { digest, ledgerRecord, list, validId, validStart, validTrialKind, validTrialRole, validTrialState,
  type ReviewMode, type TrialKind, type TrialRole, type TrialState } from './work-trials.mjs';
import { confirmedEmptyEvents, type Counts } from './usage-measurement.mjs';

export { validTrialState } from './work-trials.mjs';

// 投影に必要な列は終了判定より少ない。元台帳にも再投影にも作業名を要求しない。
interface LedgerInput extends LedgerFields {
  editTracking?: unknown;
}
interface TrialFields {
  id?: unknown; role?: unknown; kind?: unknown; state?: unknown;
  started?: unknown; ended?: unknown; targetId?: unknown; writes?: unknown;
}
interface ModelFields {
  verified?: unknown; modelEvidence?: unknown; model?: unknown; effort?: unknown; speed?: unknown;
}
interface Supplement extends ModelFields {
  id?: unknown; targetId?: unknown; parent?: unknown; observedThrough?: unknown;
  activeMs?: unknown; waitingMs?: unknown; rework?: unknown; usage?: unknown;
}
export interface ProjectedTrial {
  id: string; role: TrialRole; kind: TrialKind | null | undefined; state: TrialState;
  started: number; ended: number | null | undefined; targetId?: string;
}
export interface ProjectedLedger {
  workId: string; start: number; reviewMode?: ReviewMode;
  editTracking?: 'reserved' | 'none' | 'legacy-reserved';
  attempts: ProjectedTrial[];
}

// 個々の列を読むだけの入口。辞書形式を要求する申告には ledgerRecord を使う。
const fields = (value: unknown): object =>
  value !== null && (typeof value === 'object' || typeof value === 'function') ? value : {};
const integer = (value: unknown): value is number => Number.isSafeInteger(value);
export const timestamp = (value: unknown): value is number => integer(value) && value >= 0;
const quantity = (value: unknown) => {
  if (value === undefined || value === null) return null;
  if (!timestamp(value)) throw new Error('invalid numeric observation');
  return value;
};
const allowed = <const T extends string | boolean>(value: unknown, values: readonly T[]) =>
  values.find(entry => entry === value) ?? null;
const classification = <const T extends string | boolean>(value: unknown, values: readonly T[]) => {
  if (value == null) return null;
  const entry = allowed(value, values);
  if (entry === null) throw new Error('invalid observation classification');
  return entry;
};
const optionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean';

// 窓や台帳の欠測で false に上書きする入口でも、元の申告を先に検査する。
export function validateInventory(value: unknown, comparison?: unknown) {
  if (!optionalBoolean(value)) throw new Error('invalid inventory flag');
  if (comparison !== undefined && (!ledgerRecord(comparison) || !optionalBoolean(comparison.inventoryComplete))) {
    throw new Error('invalid comparison plan');
  }
}

// 台帳不在と外部試行の窓欠測で共通。検査済みの申告だけを上書きし、比較の未指定を保つ。
export function incompleteInventory<T extends object>(comparison?: T): {
  inventoryComplete: false;
  comparison?: Omit<T, 'inventoryComplete'> & { inventoryComplete: false };
} {
  return comparison === undefined ? { inventoryComplete: false } :
    { inventoryComplete: false, comparison: { ...comparison, inventoryComplete: false } };
}

export const trialKind = (value: unknown) => validTrialKind(value) ? value : null;
export const hash = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export function observationWorkKey(project: unknown, workId: unknown) {
  if (!digest(project) || !validId(workId)) throw new Error('invalid work identity');
  return hash(project, workId);
}
// 保存する担当ターン、明細、親参照、強度の根拠を同じ仕事内の試行に結ぶ。
export const observationTrialKey = (work: string, id: string) => hash(work, id);

export const externalRoles = Object.freeze(['local-review', 'cloud-review', 'ci'] as const);
export const classes = Object.freeze(['bounded', 'specified', 'shared-contract', 'unknown-cause'] as const);
const arms = ['A', 'B', 'B63', 'C'] as const;
const models = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra'] as const;
const inputCounts = ['input', 'cachedInput', 'output', 'reasoning'] as const;
export const counts = Object.freeze([...inputCounts, 'total'] as const);
const recordedOutcomes = ['failed', 'stopped', 'unaccepted', 'unknown'] as const;
export const outcomes = Object.freeze(['accepted', 'acceptance-unconfirmed', ...recordedOutcomes] as const);

// 旧記録も予約の欠測が判明したら未確認。作業がなかったとの確認は別に受け取る。
function hasReservation(work: LedgerInput) {
  const projected = allowed(work.editTracking, ['reserved', 'legacy-reserved']) !== null;
  const attempts = work.attempts;
  if (!list(attempts)) throw new Error('invalid ledger');
  return attempts.some(row => {
    if (row == null) throw new TypeError("Cannot read properties of " + row + " (reading 'role')");
    const a: TrialFields = fields(row);
    return (a.role === 'parent' || a.role === 'worker') && (list(a.writes) ? a.writes.length > 0 : projected);
  });
}

export function missingEdits(work: LedgerInput, { editCoverage }: { editCoverage?: unknown }) {
  if (editCoverage === undefined) return Object.hasOwn(work, 'editBase') ||
    (Object.hasOwn(work, 'editTracking') && work.editTracking !== 'legacy-reserved');
  if (editCoverage === 'unchanged') return false;
  if (editCoverage === 'missing') return true;
  if (editCoverage !== 'complete') throw new Error('invalid edit coverage');
  return !hasReservation(work);
}

// 呼び出し側で readLedger の直後、標準入力に渡す前にも使える。
// 実行担当名、所有パス、依存関係、自由記述などは観測に渡さない。
export function projectLedger(input: unknown): ProjectedLedger | null {
  if (input === null) return null;
  const work: LedgerInput = fields(input);
  const { workId, start, attempts } = work;
  const reviewMode = reviewModeOf(work);
  if (!reviewMode || !validId(workId) || !validStart(reviewMode, start) || !list(attempts)) throw new Error('invalid ledger');
  const marker: Pick<ProjectedLedger, 'reviewMode' | 'editTracking'> = Object.hasOwn(work, 'reviewMode') ? { reviewMode } : {};
  if (Object.hasOwn(work, 'editBase') || allowed(work.editTracking, ['reserved', 'none']) !== null)
    marker.editTracking = hasReservation(work) ? 'reserved' : 'none';
  else if (hasReservation(work)) marker.editTracking = 'legacy-reserved';
  return { workId, start, ...marker, attempts: attempts.map(row => {
    if (row == null) throw new TypeError('invalid ledger trial');
    const { id, role, kind, state, started, ended, targetId }: TrialFields = fields(row);
    if (!validId(id) || !validTrialRole(reviewMode, role) ||
        (kind != null && !validTrialKind(kind)) ||
        !validTrialState(state) ||
        !integer(started) || (ended != null && !integer(ended))) {
      throw new Error('invalid ledger trial');
    }
    // 従来の観測と同じく、未確認の対象値は渡さず照合済みの追補を使う。
    const trial: ProjectedTrial = { id, role, kind, state, started, ended };
    if (digest(targetId)) trial.targetId = targetId;
    return trial;
  }) };
}

function pickCounts(value: unknown): Counts {
  if (!ledgerRecord(value)) throw new Error('invalid token counts');
  const result: Counts = { input: null, cachedInput: null, output: null, reasoning: null };
  for (const key of inputCounts) {
    const count = value[key];
    if (count != null && !timestamp(count)) throw new Error('invalid token counts');
    result[key] = count ?? null;
  }
  return result;
}

export function usageInput(source: unknown) {
  if (!ledgerRecord(source)) return null;
  const completeThrough = source.mode === 'events' ? source.completeThrough : undefined;
  if (completeThrough !== undefined && !timestamp(completeThrough)) throw new Error('invalid coverage endpoint');
  const rows = list(source.rows) ? source.rows.map(row => {
    if (!ledgerRecord(row)) return null;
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
    complete: source.complete === true, completeThrough,
    rows: unique && [...unique].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row),
  };
}

export function modelInput(input: unknown) {
  const meta: ModelFields = fields(input);
  const verified = meta.verified;
  if (verified != null && typeof verified !== 'boolean') throw new Error('invalid model verification');
  const confirmed = verified === true && digest(meta.modelEvidence);
  const model = confirmed ? allowed(meta.model, models) : null;
  return {
    model,
    effort: confirmed ? allowed(meta.effort, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) : null,
    speed: confirmed ? allowed(meta.speed, ['standard', 'fast', 'ultrafast']) : null,
  };
}

type ObservationRole = TrialRole | typeof externalRoles[number];

function run(attempt: TrialFields, role: ObservationRole, meta?: Supplement) {
  const { started, ended = null, state } = attempt;
  if (!validId(attempt.id) || !timestamp(started) || !validTrialState(state) ||
      (ended !== null && (!timestamp(ended) || ended < started)) || (state === 'running') !== (ended === null)) {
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
    id: attempt.id, role, state, started, ended, observedThrough, activeMs, waitingMs,
    kind: trialKind(attempt.kind),
    targetId,
    parent: meta?.parent ?? null, model, modelEvidence: model ? hash(meta?.modelEvidence) : null,
    effort: model ? effort : null, speed: model ? speed : null,
    rework: allowed(meta?.rework, ['same-cause', 'upward', 'parent-takeover', 'reinvestigation', 'extra-check']),
    usage: usageInput(meta?.usage),
  };
  const hasModelRecord = meta && ['verified', 'model', 'modelEvidence', 'effort', 'speed'].some(key => Object.hasOwn(meta, key));
  const confirmedNonAi = !hasModelRecord && trial.role === 'ci' && confirmedEmptyEvents(trial);
  return { ...trial, confirmedNonAi };
}

function outcomeHistory(entries: unknown = [], start: number) {
  if (!list(entries)) throw new Error('invalid outcome history');
  const byTime = new Map<number, typeof recordedOutcomes[number]>();
  for (const row of entries) {
    const entry: { at?: unknown; outcome?: unknown } = fields(row);
    const outcome = allowed(entry.outcome, recordedOutcomes);
    if (!outcome || !timestamp(entry.at) || entry.at < start ||
        (byTime.has(entry.at) && byTime.get(entry.at) !== outcome)) throw new Error('invalid outcome history');
    byTime.set(entry.at, outcome);
  }
  return [...byTime].sort(([left], [right]) => left - right);
}

type PendingRun = ReturnType<typeof run>;
export type ObservationRun = PendingRun & { parent: string | null };

// 親参照は全試行の重複と系譜を照合してから、仕事内の試行 ID として返す。
function checkAncestry(runs: PendingRun[]): asserts runs is ObservationRun[] {
  const ids = new Map(runs.map(trial => [trial.id, trial]));
  if (ids.size !== runs.length) throw new Error('duplicate trial id');
  const checked = new Set<string>();
  for (const trial of runs) {
    const visited = new Set<string>();
    let ancestor: unknown = trial.id;
    while (ancestor !== null) {
      if (typeof ancestor !== 'string') throw new Error('invalid trial ancestry');
      if (checked.has(ancestor)) break;
      const current = ids.get(ancestor);
      if (!current || visited.has(ancestor)) throw new Error('invalid trial ancestry');
      visited.add(ancestor);
      ancestor = current.parent;
    }
    for (const id of visited) checked.add(id);
  }
}

export function normalizeRecord(record: unknown) {
  const { project, work: input, measurement = {} }: { project?: unknown; work?: unknown; measurement?: unknown } = fields(record);
  const work: LedgerInput = fields(input);
  const key = observationWorkKey(project, work.workId);
  const start = work.start;
  if (!timestamp(start) || !list(work.attempts) || !ledgerRecord(measurement)) {
    throw new Error('invalid work record');
  }
  if (!optionalBoolean(measurement.isolated)) throw new Error('invalid isolation flag');
  if (measurement.match != null && !digest(measurement.match)) throw new Error('invalid comparison reference');
  if (measurement.quality !== undefined && !ledgerRecord(measurement.quality)) throw new Error('invalid quality observation');
  const extras = measurement.attempts ?? [];
  const external = measurement.external ?? [];
  if (!list(extras) || !list(external)) throw new Error('invalid measurement trials');
  const metaById = new Map<string, Supplement>();
  for (const row of extras) {
    const meta: Supplement = fields(row);
    if (!validId(meta.id)) throw new Error('invalid measurement trials');
    metaById.set(meta.id, meta);
  }

  const attempts: TrialFields[] = work.attempts.map(fields);
  const ledgerIds = new Set(attempts.map(attempt => attempt.id));
  if (metaById.size !== extras.length || [...metaById.keys()].some(id => !ledgerIds.has(id))) {
    throw new Error('unmatched measurement trial');
  }
  const reviewMode = reviewModeOf(work);
  if (!reviewMode) throw new Error('invalid review mode');
  const runs = attempts.map(attempt => {
    if (!validTrialRole(reviewMode, attempt.role)) throw new Error('invalid ledger role');
    return run(attempt, attempt.role, typeof attempt.id === 'string' ? metaById.get(attempt.id) : undefined);
  });
  for (const row of external) {
    const attempt: TrialFields & Supplement = fields(row);
    const role = allowed(attempt.role, externalRoles);
    if (!role) throw new Error('invalid external role');
    runs.push(run(attempt, role, attempt));
  }
  checkAncestry(runs);
  const acceptedAt = quantity(measurement.acceptedAt);
  let acceptedTarget = null;
  if (acceptedAt !== null) {
    if (acceptedAt < start || !digest(measurement.acceptedTarget)) throw new Error('invalid work timing or acceptance');
    acceptedTarget = measurement.acceptedTarget;
  }
  if (runs.some(trial => trial.started < start)) throw new Error('invalid work timing or acceptance');
  const editGap = missingEdits(work, measurement);
  return {
    ...(editGap && { editGap }),
    key, start, reviewMode, modeRecorded: Object.hasOwn(work, 'reviewMode'),
    category: classification(measurement.category, ['product', 'harness']),
    difficulty: classification(measurement.difficulty, classes),
    acceptedAt, acceptedTarget,
    // 旧 records は網羅欄が不明でも実測を残す。新しく投影する申告は入口で検査する。
    complete: !editGap && measurement.inventoryComplete === true,
    outcome: classification(measurement.outcome, recordedOutcomes) ?? 'unknown',
    outcomeHistory: outcomeHistory(measurement.outcomeHistory, start),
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

export type ObservationRecord = ReturnType<typeof normalizeRecord>;
export type ObservationUsage = NonNullable<ReturnType<typeof usageInput>>;
