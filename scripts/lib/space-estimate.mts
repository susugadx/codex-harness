import { requireSpace } from './space-book.mjs';
import { phaseConditions, type PhaseConditions, type PhaseObservation } from './space-history.mjs';
import { validMemoryPlan } from './space-memory.mjs';
import { digest, ledgerRecord } from './work-trials.mjs';

type Allowances = { measurementErrorBytes: number; marginBytes: number };

function sameConditions(a: PhaseConditions, b: PhaseConditions) {
  return a.phase === b.phase && a.environment === b.environment && a.parallelism === b.parallelism &&
    a.cache === b.cache && a.build === b.build && a.dependencies === b.dependencies;
}

function validateObservation(row: PhaseObservation, seen: Set<string>) {
  requireSpace(ledgerRecord(row) && digest(row.generation) && !seen.has(row.generation) &&
    validMemoryPlan(row.plannedBytes) && typeof row.complete === 'boolean' &&
    ['success', 'failure', 'interrupted', 'shortage', 'unknown'].includes(row.outcome) &&
    ['clear', 'present', 'unknown'].includes(row.interference));
  for (const bytes of [row.physicalBytes, row.commitBytes])
    requireSpace(bytes === null || bytes === 0 || validMemoryPlan(bytes));
  seen.add(row.generation);
  return { row, observed: phaseConditions(row.conditions) };
}

// 終了した世代の比較表示専用。現在の空きや予約判定は参照しない。
export function estimatePhaseMemory(conditions: PhaseConditions, history: readonly PhaseObservation[], allowances: Allowances) {
  const target = phaseConditions(conditions);
  requireSpace(Array.isArray(history) && ledgerRecord(allowances));
  const { measurementErrorBytes, marginBytes } = allowances;
  requireSpace((measurementErrorBytes === 0 || validMemoryPlan(measurementErrorBytes)) && validMemoryPlan(marginBytes));

  const seen = new Set<string>();
  const outcomes = { success: 0, failure: 0, interrupted: 0, shortage: 0, unknown: 0 };
  const interference = { clear: 0, present: 0, unknown: 0 };
  let matched = 0, incomplete = 0, reliable = 0;
  let physicalPeakBytes: number | null = null, commitPeakBytes: number | null = null;
  let uncertainPlanBytes: number | null = null;
  let smallest = Infinity, largest = 0;
  for (const entry of history) {
    const { row, observed } = validateObservation(entry, seen);
    if (!sameConditions(target, observed)) continue;
    matched++;
    outcomes[row.outcome]++;
    interference[row.interference]++;
    const { physicalBytes, commitBytes } = row;
    if (physicalBytes !== null) physicalPeakBytes = Math.max(physicalPeakBytes ?? 0, physicalBytes);
    if (commitBytes !== null) commitPeakBytes = Math.max(commitPeakBytes ?? 0, commitBytes);

    const missing = !row.complete || physicalBytes === null || commitBytes === null;
    if (missing) incomplete++;
    const peak = Math.max(physicalBytes ?? 0, commitBytes ?? 0);
    if (!missing && row.outcome === 'success' && row.interference === 'clear' && peak > 0) {
      reliable++;
      smallest = Math.min(smallest, peak);
      largest = Math.max(largest, peak);
    } else {
      // 未完走時の小さな増分などを根拠に、その世代の予定を割り込まない。
      uncertainPlanBytes = Math.max(uncertainPlanBytes ?? 0, row.plannedBytes);
    }
  }

  const floorBytes = matched ? Math.max(physicalPeakBytes ?? 0, commitPeakBytes ?? 0, uncertainPlanBytes ?? 0) : null;
  const spreadBytes = reliable ? largest - smallest : null;
  const evidence = { matched, unmatched: history.length - matched, outcomes, interference, incomplete, reliable,
    physicalPeakBytes, commitPeakBytes, uncertainPlanBytes, floorBytes, spreadBytes, measurementErrorBytes, marginBytes };
  const unavailable = { ...evidence, recommendedBytes: null, confidence: 'none' as const };
  if (floorBytes === null) return { ...unavailable, reason: 'no-match' as const };
  if (spreadBytes === null) return { ...unavailable, reason: 'no-reliable-peak' as const };
  const recommendedBytes = floorBytes + spreadBytes + measurementErrorBytes + marginBytes;
  if (!validMemoryPlan(recommendedBytes)) return { ...unavailable, reason: 'overflow' as const };
  const confidence = reliable >= 3 && reliable === matched ? 'moderate' : 'low';
  return { ...evidence, recommendedBytes, confidence, reason: null } as const;
}
