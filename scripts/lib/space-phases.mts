import { isDeepStrictEqual } from 'node:util';
import { requireSpace } from './space-book.mjs';
import { spaceCommand } from './space.mjs';
import { digest, ledgerRecord, validId } from './work-trials.mjs';

export interface PhasePlan {
  workId: string;
  attempt: string;
  drive: string;
  system: 'windows' | 'wsl';
  bytes: number;
  memoryBytes: number;
  observeGuest?: () => unknown;
}

type Outcome = { generation: string; stopped: boolean; success: boolean };

// 親が選んだ一工程だけを実行する。処理中はロックを保持せず、予約の世代を固定する。
export async function runSpacePhase(options: Parameters<typeof spaceCommand>[0], directory: string,
  plan: PhasePlan, execute: (generation: string) => Outcome | Promise<Outcome>) {
  const { workId, attempt, drive, system, bytes, memoryBytes, observeGuest } = plan;
  const store = {
    root: options.root, measure: options.measure,
    // 通知先は通常の spaceCommand と同じく、判定が確定してから取得する。
    get observeComparison() { return options.observeComparison; },
  };
  const request = () => ({ workId, attempt, drive, observation: system === 'wsl' ? observeGuest?.() : undefined });
  requireSpace(typeof execute === 'function');
  const start = spaceCommand(store, 'start', directory, { ...request(), system, bytes, memoryBytes });
  requireSpace('windows' in start);
  if (!start.allowed) return { state: 'held', at: 'start', report: start } as const;
  requireSpace('generation' in start && digest(start.generation));
  const generation = start.generation;
  const before = spaceCommand(store, 'before', directory, { ...request(), generation });
  requireSpace('windows' in before);
  if (!before.allowed) return { state: 'held', at: 'before', generation, report: before } as const;
  requireSpace('generation' in before && before.generation === generation);

  // 例外・応答断・停止不明を finally で解放しない。親が status と実行原本を照合する。
  const result = await execute(generation);
  if (result?.generation !== generation || result.stopped !== true)
    return { state: 'unconfirmed', generation } as const;
  const success = result.success === true;
  const end = spaceCommand(store, 'end', directory, { ...request(), generation, stopped: true });
  requireSpace('released' in end && end.released);
  return { state: 'released', generation, success, after: end.after } as const;
}

// 親が最新の実行原本と現物から再照合した値。工程が出力しない場合も空の一覧を固定する。
export interface PhaseEvidence {
  id: string;
  generation: string;
  targetId: string;
  inputs: string;
  dependencies: string;
  environment: string;
  artifacts: string;
  evidence: string;
  predecessors: readonly { id: string; artifacts: string }[];
}

function matches(current: PhaseEvidence, saved: unknown, reusable: Map<string, string>) {
  if (!ledgerRecord(saved) || saved.state !== 'released' || saved.success !== true || saved.id !== current.id)
    return false;
  for (const key of ['generation', 'targetId', 'inputs', 'dependencies', 'environment', 'artifacts', 'evidence'] as const)
    if (!digest(current[key]) || saved[key] !== current[key]) return false;
  if (!Array.isArray(current.predecessors) || !isDeepStrictEqual(saved.predecessors, current.predecessors)) return false;
  for (const source of current.predecessors) {
    if (!source || !validId(source.id) || !digest(source.artifacts) || reusable.get(source.id) !== source.artifacts)
      return false;
  }
  return true;
}

// 同じ世代を二つの工程に充てたら、先に現れた方の証拠も使わない。
export function reusablePhases(checks: readonly { current: PhaseEvidence; saved?: unknown }[], fullRecheck: boolean) {
  if (fullRecheck !== false) return [];
  const ids = new Set<string>();
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const { current, saved } of checks) {
    requireSpace(validId(current.id) && !ids.has(current.id));
    ids.add(current.id);
    const generations = new Set([current.generation, ledgerRecord(saved) ? saved.generation : null]);
    for (const generation of generations) {
      if (!digest(generation)) continue;
      if (seen.has(generation)) repeated.add(generation);
      seen.add(generation);
    }
  }
  // 依存順に照合し、前工程が不明ならその出力に依存する工程も再検査する。
  const reusable = new Map<string, string>();
  for (const { current, saved } of checks) {
    if (!repeated.has(current.generation) && matches(current, saved, reusable))
      reusable.set(current.id, current.artifacts);
  }
  return [...reusable.keys()];
}
