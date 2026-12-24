import { requireSpace } from './space-book.mjs';
import { memoryPressure, validMemoryPlan } from './space-memory.mjs';
import { digest, ledgerRecord, validId } from './work-trials.mjs';

export type PhaseConditions = {
  phase: string; environment: string; parallelism: number; cache: string; build: string; dependencies: string;
};

export type PhaseObservation = {
  generation: string;
  conditions: PhaseConditions;
  plannedBytes: number;
  outcome: 'success' | 'failure' | 'interrupted' | 'shortage' | 'unknown';
  interference: 'clear' | 'present' | 'unknown';
  physicalBytes: number | null;
  commitBytes: number | null;
  complete: boolean;
};

export function phaseConditions(value: unknown): PhaseConditions {
  requireSpace(ledgerRecord(value));
  const { phase, environment, parallelism, cache, build, dependencies } = value;
  requireSpace(validId(phase) && validId(environment) && validMemoryPlan(parallelism) &&
    validId(cache) && validId(build) && validId(dependencies));
  return { phase, environment, parallelism, cache, build, dependencies };
}

function nonnegative(value: unknown): value is number {
  return value === 0 || validMemoryPlan(value);
}

// null は計測を開始できなかったか結果を回収できなかった場合。0 件の計測結果とも区別する。
function readMeasurement(value: unknown, generation: string) {
  if (value === null) return null;
  requireSpace(ledgerRecord(value) && value.generation === generation);
  const { samples, missing, maxGapMs, minAvailableBytes, peakCommittedBytes, minCommitHeadroomBytes } = value;
  requireSpace(nonnegative(samples) && nonnegative(missing) && nonnegative(maxGapMs));
  const interval = { samples, missing, maxGapMs };
  if (samples === 0) {
    requireSpace(minAvailableBytes === null && peakCommittedBytes === null && minCommitHeadroomBytes === null);
    return { ...interval, minAvailableBytes, peakCommittedBytes, minCommitHeadroomBytes };
  }
  requireSpace(nonnegative(minAvailableBytes) && nonnegative(peakCommittedBytes) &&
    nonnegative(minCommitHeadroomBytes));
  return { ...interval, minAvailableBytes, peakCommittedBytes, minCommitHeadroomBytes };
}

// 予約分を引く前の実測だけを使い、元の判定や追加情報を履歴へ転記しない。
function sample(report: unknown, plannedBytes: number) {
  requireSpace(ledgerRecord(report) && ledgerRecord(report.memory) && report.memory.plannedBytes === plannedBytes);
  return memoryPressure(report.memory.sample, [], 0).sample;
}

export function summarizePhase(row: unknown, run: unknown) {
  requireSpace(ledgerRecord(row) && ledgerRecord(run));
  const { generation, outcome, interference } = run;
  requireSpace(digest(generation) && generation === row.generation && row.active === false &&
    validMemoryPlan(row.memoryBytes) && ledgerRecord(row.before) && row.before.allowed === true);
  requireSpace(outcome === 'success' || outcome === 'failure' || outcome === 'interrupted' ||
    outcome === 'shortage' || outcome === 'unknown');
  requireSpace(interference === 'clear' || interference === 'present' || interference === 'unknown');
  const conditions = phaseConditions(run.conditions);
  const before = sample(row.before, row.memoryBytes);
  const after = sample(row.after, 0);
  const during = readMeasurement(run.measurement, generation);
  const physicalBytes = before && during && during.minAvailableBytes !== null ?
    Math.max(0, before.availableBytes - during.minAvailableBytes) : null;
  const commitBytes = before && during && during.peakCommittedBytes !== null ?
    Math.max(0, during.peakCommittedBytes - before.committedBytes) : null;
  // 1 秒ごとの計測で丸 1 回以上抜け得る空白は、観測値を残しつつ不完全として扱う。
  const complete = before !== null && after !== null && during !== null && during.samples > 0 &&
    during.missing === 0 && during.maxGapMs <= 2000;
  const observation: PhaseObservation = {
    generation, conditions, plannedBytes: row.memoryBytes, outcome, interference, physicalBytes, commitBytes, complete,
  };
  return { observation, before, during, after };
}
