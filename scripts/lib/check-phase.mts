import { isDeepStrictEqual } from 'node:util';
import { requireSpace } from './space-book.mjs';
import { reusablePhases, runSpacePhase, type PhaseEvidence, type PhasePlan } from './space-phases.mjs';
import { spaceCommand } from './space.mjs';
import { digest, ledgerRecord, validId } from './work-trials.mjs';

type Options = Parameters<typeof spaceCommand>[0];
type Owner = Pick<PhasePlan, 'workId' | 'attempt'>;
type Conditions = Omit<PhaseEvidence, 'generation' | 'artifacts' | 'evidence'> & { definition: string };
type Start = Conditions & Owner & { generation: string };

export interface CheckPhaseRecord {
  start: Start;
  result?: {
    stopped: boolean;
    state: 'passed' | 'failed' | 'start-failed' | 'target-unavailable' | 'unconfirmed';
    evidence: string;
    artifacts: string;
  };
}

type Outcome = NonNullable<CheckPhaseRecord['result']>;
type Save = (record: CheckPhaseRecord) => boolean | Promise<boolean>;
type Execute = (start: Start) => CheckPhaseRecord | Promise<CheckPhaseRecord>;

function status(options: Options, directory: string, { workId, attempt }: Owner) {
  const response = spaceCommand(options, 'status', directory, { workId, attempt });
  requireSpace('reservations' in response && response.reservations && !response.pendingSave);
  return response.reservations;
}

function validConditions(check: Conditions) {
  return validId(check.id) && digest(check.targetId) && digest(check.definition) && digest(check.inputs) &&
    digest(check.dependencies) && digest(check.environment) && Array.isArray(check.predecessors) &&
    Array.from(check.predecessors).every(p => p && validId(p.id) && digest(p.artifacts));
}

function stopped(start: Start, actual: CheckPhaseRecord) {
  const result = actual?.result;
  if (!isDeepStrictEqual(start, actual?.start) || result?.stopped !== true ||
      !digest(result.evidence) || !digest(result.artifacts) ||
      !['passed', 'failed', 'start-failed', 'target-unavailable', 'unconfirmed'].includes(result.state))
    return;
  return result;
}

function allowed(report: unknown) {
  return ledgerRecord(report) && report.allowed === true;
}

// previous は親が直前に照合した末尾世代。中断した呼び出しをそのまま再送しても起動しない。
export async function runCheckPhase(options: Options, directory: string, plan: PhasePlan, check: Conditions,
  hooks: { previous: string | null; save: Save; execute: Execute }) {
  const { workId, attempt } = plan;
  const { id } = check;
  const { previous, save, execute } = hooks;
  requireSpace(validConditions(check) && typeof save === 'function' && typeof execute === 'function');
  const rows = status(options, directory, plan);
  requireSpace(!rows.some(row => row.active) && (rows.at(-1)?.generation ?? null) === previous);
  const outcome: { state: Outcome['state'] } = { state: 'unconfirmed' };
  const phase = await runSpacePhase(options, directory, plan, async generation => {
    const start = { ...structuredClone(check), workId, attempt, generation };
    requireSpace(await save({ start: structuredClone(start) }) === true);
    // 保存を待つ間に世代が交代・解放されていないことも確かめる。
    const updated = status(options, directory, plan);
    const latest = updated.at(-1);
    requireSpace((updated.at(-2)?.generation ?? null) === previous);
    requireSpace(latest?.active && latest.generation === generation && allowed(latest.before));
    const result = stopped(start, await execute(structuredClone(start)));
    if (!result) return { generation, stopped: false, success: false };
    outcome.state = result.state;
    requireSpace(await save({ start, result }) === true);
    return { generation, stopped: true, success: outcome.state === 'passed' };
  });
  const state = phase.state === 'held' ? 'not-run' : phase.state === 'released' ? outcome.state : 'unconfirmed';
  return { id, state, phase } as const;
}

// 復旧では検査を起動しない。保存断なら同じ実行の原本から停止記録を補い、未解放時だけ end を行う。
export async function recoverCheckPhase(options: Options, directory: string, plan: PhasePlan,
  saved: CheckPhaseRecord, actual: CheckPhaseRecord, save: Save) {
  const { workId, attempt, drive, system, observeGuest } = plan;
  const { start } = saved;
  const result = stopped(start, actual);
  requireSpace(result && validConditions(start) && start.workId === workId && start.attempt === attempt &&
    (!Object.hasOwn(saved, 'result') || isDeepStrictEqual(saved.result, result)));
  const { generation, id } = start;
  const row = status(options, directory, plan).at(-1);
  requireSpace(row && row.generation === generation && row.system === system && allowed(row.before));
  if (!saved.result) requireSpace(await save({ start, result }) === true);
  if (row.active) {
    const end = spaceCommand(options, 'end', directory, { workId, attempt, drive, generation, stopped: true,
      observation: system === 'wsl' ? observeGuest?.() : undefined });
    requireSpace('released' in end && end.released);
  } else requireSpace(ledgerRecord(row.after));
  return { id, generation, action: row.active ? 'released' : 'already-released', result } as const;
}

// 同じ試行の各世代に対する最新の保存内容を、配列の受取順ではなく予約簿の順に照合する。
export function reusableCheckPhases(options: Options, directory: string, owner: Owner & { targetId: string },
  current: readonly (PhaseEvidence & { definition: string })[], history: readonly CheckPhaseRecord[],
  fullRecheck: boolean, unstarted: readonly string[] = []) {
  if (fullRecheck !== false || !digest(owner.targetId)) return [];
  const rows = status(options, directory, owner);
  if (rows.some(row => row.active)) return [];
  const records = new Map(history.map(record => [record.start.generation, record]));
  requireSpace(records.size === history.length);
  const latest = new Map<string, { record: CheckPhaseRecord; index: number }>();
  for (const [index, row] of rows.entries()) {
    const record = records.get(row.generation);
    // before は最後の観測だけを保持する。未起動は親が原本からも確認する。
    if (!record && unstarted.includes(row.generation) && ledgerRecord(row.after) &&
        ledgerRecord(row.before) && row.before.allowed === false) continue;
    // 検査との対応が不明な実行は、それ以前のどの成功の再試行か断定できない。
    if (!record || record.start.workId !== owner.workId || record.start.attempt !== owner.attempt ||
        !validId(record.start.id) || !ledgerRecord(row.after) || !allowed(row.before)) {
      latest.clear();
      continue;
    }
    latest.set(record.start.id, { record, index });
  }
  return reusablePhases(current.map(check => {
    const last = latest.get(check.id);
    if (!last || check.targetId !== owner.targetId || !validConditions(check) || last.record.start.definition !== check.definition ||
        check.predecessors.some(p => (latest.get(p.id)?.index ?? Infinity) >= last.index))
      return { current: check };
    const { start } = last.record;
    const result = stopped(start, last.record);
    const saved = result && { ...start, evidence: result.evidence, artifacts: result.artifacts,
      state: 'released', success: result.state === 'passed' };
    return { current: check, saved };
  }), false);
}
