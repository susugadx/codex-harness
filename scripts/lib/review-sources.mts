import { isDeepStrictEqual } from 'node:util';
import { agentRecommendation } from './model-selection.mjs';
import { checks, digest, list, validId, validStart } from './work-trials.mjs';

import type { CheckRole, ReviewMode } from './work-trials.mjs';

export interface ReviewContext {
  mode: ReviewMode | null;
  recorded: boolean;
  valid: boolean;
}

// 台帳から読み取れた行。観測では担当や作業名、依存が意図的に省かれる。
export interface TrialFields {
  id?: unknown; role?: unknown; agent?: unknown; task?: unknown;
  targetId?: unknown; state?: unknown; design?: unknown; dependsOn?: unknown;
}
export interface ReviewWork {
  workId?: unknown; start?: unknown; attempts: readonly TrialFields[];
}

type Severity = 'major' | 'minor' | 'P0' | 'P1' | 'P2' | 'P3';
type External = typeof externalChecks[number];
type Source = CheckRole | External;
type Inspection = typeof inspectionStates[number];
type SourceStatus = Record<Source, Inspection | 'not-applicable'>;

export interface ReferenceFields {
  source?: unknown; workId?: unknown; targetId?: unknown; attemptId?: unknown; head?: unknown;
  rawRef?: unknown; number?: unknown; severity?: unknown; cause?: unknown; location?: unknown; condition?: unknown;
}
export interface RoleFinding extends ReferenceFields {
  severity: 'major' | 'minor'; location: string; condition: string;
}
// 原文位置を保全しても転記不足や対象不明のままの場合がある。
export interface ReportFinding extends ReferenceFields {
  source: Source; rawRef: string; number: number; severity: Severity;
}
export type Finding = RoleFinding | ReportFinding;
export interface ReportFields extends ReferenceFields {
  verified?: unknown; readOk?: unknown; agent?: unknown; role?: unknown;
  incomplete?: unknown; findings?: unknown; count?: unknown; complete?: unknown;
  model?: unknown; effort?: unknown; fullInput?: unknown; exit?: unknown;
  thorough?: unknown; settingRef?: unknown;
}
interface ReviewFields {
  head?: unknown; local?: unknown; cloud?: unknown; previous?: unknown;
  mapping?: { head?: unknown; targetId?: unknown; evidence?: unknown } | null;
  ci?: { head?: unknown; passed?: unknown; evidence?: unknown } | null;
}

export function reportFields(value: unknown): ReportFields | undefined {
  if (value !== null && typeof value === 'object') return value;
}
const isRole = (source: unknown): source is CheckRole => checks.some(role => role === source);
const isSource = (source: unknown): source is Source => sources.some(name => name === source);
const roleSeverity = (value: unknown): value is RoleFinding['severity'] => value === 'major' || value === 'minor';

const localReview = agentRecommendation({ role: 'local-review' });
const externalChecks = ['local-review', 'cloud-review'] as const;
export const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const sources = Object.freeze([...checks, ...externalChecks]);
const reviewSources = Object.freeze({
  'four-source': sources, 'two-source': Object.freeze(externalChecks)
});
const inspectionStates = Object.freeze(['complete', 'not-run', 'incomplete', 'unavailable'] as const);
const commitId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const externalSeverity = (value: unknown): value is Severity => roleSeverity(value) ||
  value === 'P0' || value === 'P1' || value === 'P2' || value === 'P3';
export const rawReference = (value: unknown): value is string => hasText(value) && value === value.trim();

// 同じ位置でも転記が矛盾する間は両方を保持し、原文との照合を待つ。
export function reviewKey(ref: ReferenceFields) {
  return JSON.stringify([ref.source, ref.targetId, ref.attemptId, ref.head, ref.rawRef, ref.number,
    ref.severity, ref.cause, ref.location, ref.condition]);
}

export function originalPosition(ref: ReferenceFields | null | undefined) {
  return JSON.stringify([ref?.rawRef, ref?.number]);
}

function completeFinding(f: ReportFinding) {
  return rawReference(f.rawRef) && hasText(f.cause) &&
    (isRole(f.source) ? validRoleFinding(f) : externalSeverity(f.severity));
}

export function validRoleFinding(value: unknown): value is RoleFinding {
  const f = reportFields(value);
  return !!f && roleSeverity(f.severity) && [f.location,f.condition].every(hasText);
}

// Cloud の同一 HEAD への再照合では検証対象 ID が変わり得る。
export function reportOrigin(source: Source, report: ReferenceFields) {
  return JSON.stringify([source, source === 'cloud-review' ? report.head : report.targetId,
    isRole(source) ? report.attemptId : undefined]);
}

export function attributableFinding(value: unknown, work: ReviewWork, reviewMode: ReviewMode | null): value is ReportFinding {
  const ref = reportFields(value);
  if (!ref || !isSource(ref.source) || ref.workId !== work.workId ||
      !rawReference(ref.rawRef) ||
      typeof ref.number !== 'number' || !Number.isSafeInteger(ref.number) || ref.number < 1) return false;
  if (isRole(ref.source)) {
    if (ref.head !== undefined || !roleSeverity(ref.severity)) return false;
    // 2経路への混入や方式不明では処置不可。試行や対象の形式不備も含め原文位置を保全する。
    if (reviewMode !== 'four-source') return true;
    return digest(ref.targetId) &&
      work.attempts.some(a => a.id === ref.attemptId && a.role === ref.source && a.targetId === ref.targetId);
  }
  return digest(ref.targetId) && ref.attemptId === undefined && externalSeverity(ref.severity) &&
    (ref.source === 'cloud-review' ? commitId(ref.head) : ref.head === undefined);
}

const missingReport = (name: Source) => name + ' の原文参照または所見一覧なし';
const invalidCount = (name: Source) => name + ' の所見件数不一致または必須項目不足';
const offTarget = (name: Source) => name + ' の最新対象の証拠なし';
const incompleteCheck = (name: Source) => name + ' の検査未完了または実行条件不足';
const priorConflict = '過去の所見参照が重複または原文と不一致';
const duplicateReport = (name: Source) => name + ' の原文参照が重複';

function checkPrerequisites(workId: unknown, targetId: unknown, reviews: ReviewFields | undefined, problems: string[]) {
  const { head, mapping, ci } = reviews ?? {};
  if (!validId(workId) || !commitId(head) || mapping?.head !== head ||
      mapping.targetId !== targetId || !hasText(mapping.evidence)) problems.push('検証対象と最新 HEAD の対応不足');
  if (!commitId(head) || ci?.head !== head || ci.passed !== true || !hasText(ci.evidence))
    problems.push('最新 HEAD の必須 CI 未確認');
}

// 原文をどの対象の報告として照合できるかは、検査自体の完了と区別する。
export function attributableReview(name: External, value: unknown, workId: unknown): value is ReportFields & { targetId: string } {
  const report = reportFields(value);
  return report?.verified === true && report.readOk === true && report.workId === workId &&
    digest(report.targetId) && (name !== 'cloud-review' || commitId(report.head));
}

// fullInput は親が確認した取得範囲。影響先の調査完了は complete で別に確認する。
function completeExternal(name: External, report: ReportFields) {
  if (report.complete !== true) return false;
  return name === 'local-review'
    ? report.model === localReview.model && report.effort === localReview.effort &&
      report.fullInput === true && report.exit === 0
    : report.thorough === true && hasText(report.settingRef);
}

// 読めた所見の位置を保持し、一覧全体の完全性と区別する。
function reportPositions(name: Source, reply: ReportFields, rawRef: string, rows: unknown[], workId: unknown,
  findings: Map<string, Finding>) {
  const role = isRole(name);
  let complete = reply.count === rows.length;
  for (const [index, row] of rows.entries()) {
    const f = reportFields(row);
    if (!f || !externalSeverity(f.severity) || (role && !roleSeverity(f.severity))) {
      complete = false;
      continue;
    }
    const number = index + 1;
    const ref: ReportFinding = { source: name, workId, targetId: reply.targetId, rawRef, number,
      severity: f.severity, cause: hasText(f.cause) ? f.cause : null };
    if (role) {
      ref.attemptId = reply.attemptId;
      ref.location = hasText(f.location) ? f.location : null;
      ref.condition = hasText(f.condition) ? f.condition : null;
    }
    if (!completeFinding(ref)) complete = false;
    if (name === 'cloud-review') ref.head = reply.head;
    findings.set(reviewKey(ref), ref);
  }
  return complete;
}

// 未取得の欄も JSON に残す。参照の有無と、原文の取得・重複判定は別の事実。
interface SourceReferences {
  workId: string | null; start: number | null; targetId: string | null; head: string | null;
  local: string | null; cloud: string | null; duplicate?: boolean;
}
type Metadata =
  | { reviewMode?: never; sourceStatus?: never; sourceRefs?: never }
  | { reviewMode: 'four-source' | null; sourceStatus: SourceStatus; sourceRefs?: never }
  | { reviewMode: 'two-source'; sourceStatus: SourceStatus; sourceRefs: SourceReferences };

function sourceReferences(work: ReviewWork, targetId: unknown, head: unknown, local: ReportFields | undefined,
  cloud: ReportFields | undefined, sharedReview: boolean) {
  const ref = (report: ReportFields | undefined) => rawReference(report?.rawRef) ? report.rawRef : null;
  const refs: SourceReferences = {
    workId: validId(work.workId) ? work.workId : null,
    start: validStart('two-source', work.start) ? work.start : null,
    targetId: digest(targetId) ? targetId : null,
    head: commitId(head) ? head : null,
    local: ref(local), cloud: ref(cloud)
  };
  if (refs.local && refs.local === refs.cloud) refs.duplicate = sharedReview;
  return refs;
}

// 検査の成否と読み取れた原所見は別に扱う。複数 task の一つでも不足なら件数は未確定。
export function reviewInventory(work: ReviewWork, { mode: reviewMode, recorded }: ReviewContext, targetId: unknown,
  raw: unknown, findings: Map<string, Finding>, problems: string[]) {
  const reviews: ReviewFields | undefined = raw !== null && typeof raw === 'object' ? raw : undefined;
  const { head, previous } = reviews ?? {};
  const local = reportFields(reviews?.local), cloud = reportFields(reviews?.cloud);
  // 不正な方式は完了不可。帰属を確認できる原所見は全経路から残す。
  const required: readonly Source[] = reviewMode === null ? sources : reviewSources[reviewMode];
  const bySource: Record<External, number | null> & Partial<Record<CheckRole, number | null>> =
    { ...(reviewMode !== 'two-source' && { 'harness-qa': 0, 'harness-reviewer': 0 }), 'local-review': 0, 'cloud-review': 0 };
  const roleStatus = reviewMode === 'two-source' ? 'not-applicable' : 'complete';
  const sourceStatus: SourceStatus = { 'harness-qa': roleStatus, 'harness-reviewer': roleStatus,
    'local-review': 'complete', 'cloud-review': 'complete' };
  const originals = new Map<string, Source>();
  let sharedReview = false;
  const carried = new Set<string>();
  const prior = new Map<string, string>();
  function missing(name: Source, state: Inspection = 'incomplete') {
    if (!required.includes(name)) return;
    bySource[name] = null;
    // 追加 task や持ち越しとの照合でも、取得が必要な原文の欠落を隠さない。
    const current = sourceStatus[name];
    if (current !== 'not-applicable' && inspectionStates.indexOf(state) > inspectionStates.indexOf(current))
      sourceStatus[name] = state;
  }
  function collect(name: Source, reply: ReportFields) {
    const rawRef = reply?.rawRef;
    if (!rawReference(rawRef) || !list(reply.findings)) {
      problems.push(missingReport(name));
      missing(name);
      return false;
    }
    const owner = originals.get(rawRef);
    if (owner) {
      problems.push(duplicateReport(name));
      if (owner === 'local-review' && name === 'cloud-review') sharedReview = true;
      missing(owner);
      missing(name);
    } else originals.set(rawRef, name);
    const complete = reportPositions(name, reply, rawRef, reply.findings, work.workId, findings);
    if (!complete) {
      problems.push(invalidCount(name));
      missing(name);
    } else {
      const count = bySource[name];
      if (count != null) bySource[name] = count + reply.findings.length;
    }
    return complete;
  }
  function external(name: External, report: unknown, current: boolean) {
    const attributable = attributableReview(name, report, work.workId);
    if (attributable) collect(name, report);
    if (!attributable || !current || report.targetId !== targetId) {
      problems.push(offTarget(name));
      missing(name, report === undefined ? 'not-run' : !attributable ? 'unavailable' : 'incomplete');
      return;
    }
    if (!completeExternal(name, report)) {
      problems.push(incompleteCheck(name));
      missing(name);
    }
  }
  function carryForward() {
    if (!list(previous)) {
      problems.push('過去の未解決所見一覧なし');
      return;
    }
    const seen = new Set<string>();
    for (const ref of previous) {
      if (!attributableFinding(ref, work, reviewMode)) {
        problems.push('過去の所見参照が不正');
        continue;
      }
      // 混入した担当の試行を入力から除いた後も、原文と帰属の確認が済むまで保留する。
      if (!required.includes(ref.source)) problems.push('持ち越しに対象外の担当所見あり');
      if (!completeFinding(ref)) {
        problems.push('持ち越した所見の転記不足');
      }
      // 同じ Cloud 原文を同じ HEAD で照合した場合だけ、現行の検証 ID で処置を取り直す。
      const current = ref.source === 'cloud-review' && ref.head === head && digest(targetId) &&
        cloud?.targetId === targetId && cloud.rawRef === ref.rawRef ? { ...ref, targetId } : ref;
      const key = reviewKey(current);
      const owner = originals.get(ref.rawRef);
      const origin = reportOrigin(ref.source, ref);
      const previousOrigin = prior.get(ref.rawRef);
      const same = isDeepStrictEqual(current, findings.get(key));
      const position = originalPosition(ref);
      if (seen.has(position) || (owner && !same) || (previousOrigin && previousOrigin !== origin)) {
        problems.push(priorConflict);
        if (owner) missing(owner);
      }
      prior.set(ref.rawRef, origin);
      if (!same) {
        findings.set(reviewKey(ref), ref);
        carried.add(reviewKey(ref));
      }
      seen.add(position);
    }
  }
  checkPrerequisites(work.workId, targetId, reviews, problems);
  external('local-review', reviews?.local, true);
  external('cloud-review', reviews?.cloud, commitId(head) && cloud?.head === head);
  // 再集計で同一の旧保存物を新しい結果と誤認しないよう、旧台帳の返却形式を保つ。
  let metadata: Metadata;
  // 0件でも検査原文の対応を残す。参照は親の手元で照合し、観測結果に出さない。
  if (reviewMode === 'two-source') {
    const refs = sourceReferences(work, targetId, head, local, cloud, sharedReview);
    if (refs.start === null) problems.push('仕事の開始時刻が未確定');
    metadata = { reviewMode, sourceStatus, sourceRefs: refs };
  } else metadata = recorded ? { reviewMode, sourceStatus } : {};
  return { head, reviewMode, bySource, metadata, collect, missing, carryForward, carried,
    matchesReferences: (c: { localRef?: unknown; cloudRef?: unknown }) => c.localRef === local?.rawRef && c.cloudRef === cloud?.rawRef,
    isOriginal: (ref: string) => originals.has(ref) || prior.has(ref) };
}
