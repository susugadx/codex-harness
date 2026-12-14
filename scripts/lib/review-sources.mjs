import { isDeepStrictEqual } from 'node:util';
import { agentRecommendation } from './model-selection.mjs';
import { checks, digest, validId, validStart } from './work-trials.mjs';

const localReview = agentRecommendation({ role: 'local-review' });
const externalChecks = ['local-review', 'cloud-review'];
export const hasText = value => typeof value === 'string' && value.trim().length > 0;
const sources = Object.freeze([...checks, ...externalChecks]);
const reviewSources = Object.freeze({
  'four-source': sources, 'two-source': Object.freeze(externalChecks)
});
const inspectionStates = Object.freeze(['complete', 'not-run', 'incomplete', 'unavailable']);
const commitId = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const externalSeverity = value => ['major','minor','P0','P1','P2','P3'].includes(value);
export const rawReference = value => hasText(value) && value === value.trim();

// 同じ位置でも転記が矛盾する間は両方を保持し、原文との照合を待つ。
export function reviewKey(ref) {
  return JSON.stringify([ref.source, ref.targetId, ref.attemptId, ref.head, ref.rawRef, ref.number,
    ref.severity, ref.cause, ref.location, ref.condition]);
}

export function originalPosition(ref) {
  return JSON.stringify([ref?.rawRef, ref?.number]);
}

function completeFinding(f) {
  return rawReference(f.rawRef) && hasText(f.cause) &&
    (checks.includes(f.source) ? validRoleFinding(f) : externalSeverity(f.severity));
}

export function validRoleFinding(f) {
  return ['major','minor'].includes(f?.severity) && [f.location,f.condition].every(hasText);
}

// Cloud の同一 HEAD への再照合では検証対象 ID が変わり得る。
export function reportOrigin(source, report) {
  return JSON.stringify([source, source === 'cloud-review' ? report.head : report.targetId,
    checks.includes(source) ? report.attemptId : undefined]);
}

export function attributableFinding(ref, work, reviewMode) {
  if (!sources.includes(ref?.source) || ref.workId !== work.workId ||
      !rawReference(ref.rawRef) ||
      !Number.isSafeInteger(ref.number) || ref.number < 1) return false;
  if (checks.includes(ref.source)) {
    if (ref.head !== undefined || !['major', 'minor'].includes(ref.severity)) return false;
    // 2経路への混入や方式不明では処置不可。試行や対象の形式不備も含め原文位置を保全する。
    if (reviewMode !== 'four-source') return true;
    return digest(ref.targetId) &&
      work.attempts.some(a => a.id === ref.attemptId && a.role === ref.source && a.targetId === ref.targetId);
  }
  return digest(ref.targetId) && ref.attemptId === undefined && externalSeverity(ref.severity) &&
    (ref.source === 'cloud-review' ? commitId(ref.head) : ref.head === undefined);
}

const missingReport = name => name + ' の原文参照または所見一覧なし';
const invalidCount = name => name + ' の所見件数不一致または必須項目不足';
const offTarget = name => name + ' の最新対象の証拠なし';
const incompleteCheck = name => name + ' の検査未完了または実行条件不足';
const priorConflict = '過去の所見参照が重複または原文と不一致';
const duplicateReport = name => name + ' の原文参照が重複';

function checkPrerequisites(workId, targetId, reviews, problems) {
  const { head, mapping, ci } = reviews ?? {};
  if (!validId(workId) || !commitId(head) || mapping?.head !== head ||
      mapping.targetId !== targetId || !hasText(mapping.evidence)) problems.push('検証対象と最新 HEAD の対応不足');
  if (!commitId(head) || ci?.head !== head || ci.passed !== true || !hasText(ci.evidence))
    problems.push('最新 HEAD の必須 CI 未確認');
}

// 原文をどの対象の報告として照合できるかは、検査自体の完了と区別する。
export function attributableReview(name, report, workId) {
  return report?.verified === true && report.readOk === true && report.workId === workId &&
    digest(report.targetId) && (name !== 'cloud-review' || commitId(report.head));
}

// fullInput は親が確認した取得範囲。影響先の調査完了は complete で別に確認する。
function completeExternal(name, report) {
  if (report.complete !== true) return false;
  return name === 'local-review'
    ? report.model === localReview.model && report.effort === localReview.effort &&
      report.fullInput === true && report.exit === 0
    : report.thorough === true && hasText(report.settingRef);
}

// 読めた所見の位置を保持し、一覧全体の完全性と区別する。
function reportPositions(name, reply, workId, findings) {
  const role = checks.includes(name);
  let complete = reply.count === reply.findings.length;
  for (const [index, f] of reply.findings.entries()) {
    if (!(role ? ['major', 'minor'].includes(f?.severity) : externalSeverity(f?.severity))) {
      complete = false;
      continue;
    }
    const number = index + 1;
    const ref = { source: name, workId, targetId: reply.targetId, rawRef: reply.rawRef, number,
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
function sourceReferences(work, targetId, head, local, cloud, sharedReview) {
  const ref = report => rawReference(report?.rawRef) ? report.rawRef : null;
  const refs = {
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
export function reviewInventory(work, { mode: reviewMode, recorded }, targetId, reviews, findings, problems) {
  const { head, local, cloud, previous } = reviews ?? {};
  // 不正な方式は完了不可。帰属を確認できる原所見は全経路から残す。
  const required = reviewSources[reviewMode] ?? sources;
  const bySource = Object.fromEntries(required.map(name => [name, 0]));
  const sourceStatus = Object.fromEntries(sources.map(name =>
    [name, required.includes(name) ? 'complete' : 'not-applicable']));
  const originals = new Map();
  let sharedReview = false;
  const carried = new Set();
  const prior = new Map();
  function missing(name, state = 'incomplete') {
    if (!required.includes(name)) return;
    bySource[name] = null;
    // 追加 task や持ち越しとの照合でも、取得が必要な原文の欠落を隠さない。
    if (inspectionStates.indexOf(state) > inspectionStates.indexOf(sourceStatus[name])) sourceStatus[name] = state;
  }
  function collect(name, reply) {
    const rawRef = reply?.rawRef;
    if (!rawReference(rawRef) || !Array.isArray(reply.findings)) {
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
    const complete = reportPositions(name, reply, work.workId, findings);
    if (!complete) {
      problems.push(invalidCount(name));
      missing(name);
    } else if (required.includes(name) && bySource[name] !== null) bySource[name] += reply.count;
    return complete;
  }
  function external(name, report, current) {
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
    if (!Array.isArray(previous)) {
      problems.push('過去の未解決所見一覧なし');
      return;
    }
    const seen = new Set();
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
  external('local-review', local, true);
  external('cloud-review', cloud, commitId(head) && cloud?.head === head);
  // 再集計で同一の旧保存物を新しい結果と誤認しないよう、旧台帳の返却形式を保つ。
  const metadata = recorded ? { reviewMode, sourceStatus } : {};
  // 0件でも検査原文の対応を残す。参照は親の手元で照合し、観測結果に出さない。
  if (reviewMode === 'two-source') {
    const refs = sourceReferences(work, targetId, head, local, cloud, sharedReview);
    if (refs.start === null) problems.push('仕事の開始時刻が未確定');
    metadata.sourceRefs = refs;
  }
  return { head, reviewMode, bySource, metadata, collect, missing, carryForward, carried,
    matchesReferences: c => c.localRef === local?.rawRef && c.cloudRef === cloud?.rawRef,
    isOriginal: ref => originals.has(ref) || prior.has(ref) };
}
