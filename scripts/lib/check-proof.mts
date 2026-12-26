import { isDeepStrictEqual } from 'node:util';
import { sha256, sortedJsonHash } from './target.mjs';
import { digest, validId, validStart, type ReviewMode } from './work-trials.mjs';

export interface CheckTarget {
  workId: string; start: number; targetId: string; reviewMode?: ReviewMode;
  base: string; head: string; tree: string; changes: string; bytes: string;
}

export interface CheckContext {
  attemptId: string; generation: string; definition: string;
  inputs: string; dependencies: string; environment: string; artifacts: string;
  predecessors: readonly { id: string; artifacts: string }[];
}

export interface ProofCheck {
  id: string; required: boolean; needs: readonly string[];
  state: string; current?: CheckContext; notApplicable?: string;
}

interface ProcessRecord {
  target: CheckTarget; id: string; context: CheckContext;
  rawRef: string; exit: number | null; stopped: boolean;
}

export interface CheckReport {
  complete: boolean; accepted: boolean;
  total: number; passed: number; failed: number; skipped: number;
}

const gitId = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

// この API の方式省略は従来通り2経路。保存時の対象とダイジェストは書き換えない。
function comparableTarget(t: CheckTarget) {
  return Object.hasOwn(t, 'reviewMode') ? t : { ...t, reviewMode: 'two-source' as const };
}

function checkTarget(t: CheckTarget) {
  const fixed = comparableTarget(t);
  if ((fixed.reviewMode !== 'two-source' && fixed.reviewMode !== 'four-source') ||
      !validId(t.workId) || !validStart(fixed.reviewMode, t.start) ||
      ![t.targetId, t.changes, t.bytes].every(digest) || ![t.base, t.head, t.tree].every(gitId))
    throw new Error('固定対象の情報が不足しています');
  return fixed;
}

// 実行時に原本と別に保存する。失敗・停止未確認も同じ形で残し、集約の成否に依存させない。
export function captureCheckRun(record: ProcessRecord, output: Uint8Array) {
  const { target, id, context, rawRef, exit, stopped } = record;
  const saved = { target, id, context, rawRef, exit, stopped, outputHash: sha256(output) };
  return { ...saved, evidence: sortedJsonHash(saved) };
}

type CheckRun = { record: ReturnType<typeof captureCheckRun>; output?: Uint8Array };
type Inspect = (id: string, output: Uint8Array) => CheckReport;

function readReport(id: string, output: Uint8Array, inspect: Inspect) {
  try {
    const { complete, accepted, total, passed, failed, skipped } = inspect(id, output);
    if (complete !== true) return { problem: '途中出力' };
    if (![total, passed, failed, skipped].every(n => Number.isSafeInteger(n) && n >= 0) ||
        total !== passed + failed + skipped) return { problem: '件数不一致' };
    const counts = { total, passed, failed, skipped };
    return { counts, problem: accepted === true && passed > 0 && failed === 0 ? null : '検査条件未達' };
  } catch {
    return { problem: '原本を解析できません' };
  }
}

// 出力の合否は今回の検査に使うが、停止の確認は過去の失敗や任意検査にも必要。
function assessRun({ record, output }: CheckRun, inspect: Inspect) {
  if (!(output instanceof Uint8Array)) return { stopVerified: false, problem: '原本なし' };
  const verified = captureCheckRun(record, output);
  if (record.outputHash !== verified.outputHash || record.evidence !== verified.evidence)
    return { stopVerified: false, problem: '原本または実行記録が不一致' };
  const stopVerified = record.stopped === true;
  const report = readReport(record.id, output, inspect);
  if (!stopVerified) report.problem = '停止未確認';
  else if (record.exit !== 0) report.problem ??= '終了値が不正';
  return { stopVerified, ...report };
}

function validContext(c: CheckContext) {
  return validId(c.attemptId) &&
    [c.generation, c.definition, c.inputs, c.dependencies, c.environment, c.artifacts].every(digest);
}

// plan は親が確認した依存順。原本の到着順を採用順にしない。
export function assembleCheckProof(target: CheckTarget, plan: readonly ProofCheck[], runs: readonly CheckRun[],
  inspect: Inspect) {
  const fixed = checkTarget(target);
  const checks = new Map<string, ProofCheck>();
  for (const check of plan) {
    if (!validId(check.id) || checks.has(check.id) || typeof check.required !== 'boolean' ||
        !Array.isArray(check.needs) || new Set(check.needs).size !== check.needs.length ||
        !Array.from(check.needs).every(id => checks.has(id))) throw new Error('検査計画または依存順が不正です');
    checks.set(check.id, check);
  }

  const problems: string[] = [];
  const seen = new Set<string>(), refs = new Set<string>();
  const latest = new Map<string, ReturnType<typeof assessRun>>();
  const history = Array.from(runs, run => {
    const { id, context, rawRef, exit, stopped, evidence } = run.record;
    const check = checks.get(id);
    if (!check || !validId(rawRef) || !validContext(context)) throw new Error('検査記録の識別情報が不正です');
    const { generation, attemptId } = context;
    const key = id + '/' + generation;
    if (seen.has(key) || refs.has(rawRef)) problems.push(id + ': 世代内の検査または原本参照が重複');
    seen.add(key);
    refs.add(rawRef);
    const current = generation === check.current?.generation;
    const result = assessRun(run, inspect);
    if (!result.stopVerified) problems.push(id + ': ' + rawRef + ' の停止を確認できません（' + result.problem + '）');
    if (!run.record.target || !isDeepStrictEqual(comparableTarget(run.record.target), fixed))
      problems.push(id + ': 固定対象が不一致');
    if (current) {
      if (!isDeepStrictEqual(context, check.current)) problems.push(id + ': 実行条件が不一致');
      latest.set(id, result);
    }
    return { id, generation, attemptId, rawRef, evidence, exit, stopped, current, ...result };
  });

  const tests = [];
  const requiredTests: string[] = [];
  const satisfied = new Map<string, string>();
  for (const { id, needs, required, current, state, notApplicable } of plan) {
    const result = latest.get(id);
    const absent = state === 'not-applicable' && digest(notApplicable) && current === undefined;
    const notStarted = current === undefined && ['not-run', 'start-failed', 'target-unavailable'].includes(state);
    if (!result && !absent && !notStarted) {
      problems.push(id + ': 現世代の停止確認記録なし');
      continue;
    }
    if (result && !result.stopVerified) continue;
    const predecessors = needs.map(need => ({ id: need, artifacts: satisfied.get(need) }));
    if (predecessors.some(p => !p.artifacts)) {
      if (required) problems.push(id + ': 依存先が未確認');
      continue;
    }
    if (absent) {
      satisfied.set(id, notApplicable);
      continue;
    }
    const problem = state !== 'passed' ? '検査未成功'
      : !isDeepStrictEqual(current?.predecessors, predecessors) ? '先行成果物が不一致'
      : result?.problem;
    if (problem || !current || !result || !('counts' in result) || !result.counts) {
      if (required) problems.push(id + ': ' + problem);
      continue;
    }
    satisfied.set(id, current.artifacts);
    if (required) requiredTests.push(id);
    tests.push({ name: id, targetId: target.targetId, count: result.counts.passed, exit: 0, source: 'process' });
  }
  if (!requiredTests.length) problems.push('合格した必須検査がありません');
  return { problems, history, input: problems.length ? null : { targetId: target.targetId, tests, requiredTests } };
}

interface PublishedTarget extends CheckTarget {
  parents: readonly string[]; clean: boolean; headIndependent: boolean;
}

// 終了判定には検査時の ID を使い、再計算した ID は対応記録にだけ残す。
export function mapCheckTarget(target: CheckTarget, final: PublishedTarget, pr: { base: string; head: string }) {
  const fixed = checkTarget(target);
  const published = checkTarget(final);
  const sameHead = target.head === final.head;
  if (fixed.reviewMode !== published.reviewMode || final.clean !== true || pr.head !== final.head || pr.base !== target.base ||
      (['workId', 'start', 'base', 'tree', 'changes', 'bytes'] as const).some(k => target[k] !== final[k]) ||
      (sameHead ? target.targetId !== final.targetId :
        target.targetId === final.targetId || final.headIndependent !== true ||
        !isDeepStrictEqual(final.parents, [target.head])))
    throw new Error('固定対象とコミット・PR の対応を確認できません');
  return { targetId: target.targetId, head: final.head, evidence: sortedJsonHash({ target, final, pr }) };
}
