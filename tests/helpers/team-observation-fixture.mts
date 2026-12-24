import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { newWork, reserve, settle } from '../../scripts/lib/work.mjs';
import { observeTeam } from '../../scripts/lib/team-observation.mjs';
import type { ObservationRecord, ObservationRun, ObservationUsage } from '../../scripts/lib/observation-input.mjs';
import type { Counts } from '../../scripts/lib/usage-measurement.mjs';

type Arm = NonNullable<ObservationRecord['arm']>;
export interface Counter {
  id: string; from?: number | null; to?: number | null; sameGeneration?: boolean;
  before?: Counts | null; after?: Counts | null; counterGeneration?: string;
}
interface Event { id: string; at: number; counts: Counts }
interface UsageFields {
  source: NonNullable<ObservationUsage['source']>; scope: NonNullable<ObservationUsage['scope']>;
  complete: boolean; completeThrough?: number;
}
type Usage = UsageFields & ({ mode: 'events'; rows: Event[] } | { mode: 'cumulative'; rows: Counter[] });
interface Attempt {
  id: string; parent?: string; targetId?: string; verified?: boolean | null;
  model?: ObservationRun['model']; speed?: ObservationRun['speed']; effort?: ObservationRun['effort'];
  modelEvidence?: string | null; activeMs?: number | null; waitingMs?: number | null; observedThrough?: number;
  rework?: ObservationRun['rework']; usage?: Usage;
}
export interface External extends Attempt {
  role: 'ci' | 'cloud-review' | 'local-review'; started: number; ended: number; state: ObservationRun['state'];
  usage: Usage;
}
interface Quality {
  requiredChecks: ObservationRecord['requiredChecks']; followupMs?: number | null;
  regressions?: number; reopened?: number; incorrectDecisions?: number;
  severity?: ObservationRecord['severity']; unresolvedMajor?: boolean;
}
interface Metadata {
  inventoryComplete: boolean; category: ObservationRecord['category']; difficulty?: ObservationRecord['difficulty'];
  arm?: Arm | null; match?: string; isolated?: boolean; acceptedAt: number | null; acceptedTarget: string;
  interventions: number; transcriptions: number; quality: Quality;
  attempts: Attempt[]; external?: External[]; outcome?: ObservationRecord['outcome'];
  outcomeHistory?: { at: number; outcome: ObservationRecord['outcome'] }[];
}
export interface Sample { project: string; work: ReturnType<typeof newWork>; measurement: Metadata }

// 標準データは親試行・受入・品質が揃った状態から作り、各テストで欠測を再現する。
type ParentAttempt = Required<Pick<Attempt, 'id' | 'verified' | 'modelEvidence' | 'model' | 'effort' |
  'speed' | 'targetId' | 'activeMs' | 'waitingMs' | 'usage'>>;
interface InitialMetadata extends Metadata {
  arm: Arm; match: string; difficulty: 'bounded'; acceptedAt: number;
  quality: Required<Omit<Quality, 'unresolvedMajor'>>; attempts: [ParentAttempt];
}
export type PartialSample = Omit<Sample, 'measurement'> & {
  measurement: Omit<Metadata, 'quality' | 'acceptedAt'> & Partial<Pick<Metadata, 'quality' | 'acceptedAt'>>;
};
interface ComparisonPlan { base: Arm; candidate: Arm; minPairs: number; followupMs: number; inventoryComplete?: boolean }

// 欠測と実測ゼロを区別して、値が必要な箇所だけで確認する。
export function present<T>(value: T | null | undefined) {
  assert.ok(value != null);
  return value;
}

export function eventRows(attempt: Attempt) {
  const usage = present(attempt.usage);
  assert.equal(usage.mode, 'events');
  return usage.rows;
}

export function counterRows(attempt: Attempt) {
  const usage = present(attempt.usage);
  assert.equal(usage.mode, 'cumulative');
  return usage.rows;
}

export function observeComparison(data: ReturnType<typeof comparisonInput>) {
  const report = observeTeam(data);
  return { ...report, comparison: present(report.comparison) };
}

// CLI の出力は未検証のまま受け、検査する列だけを読み出す。
export function field(value: unknown, ...path: (string | number)[]): unknown {
  for (const name of path) {
    assert.ok(value !== null && typeof value === 'object' && Object.hasOwn(value, name));
    value = Reflect.get(value, name);
  }
  return value;
}
export function arrayField(value: unknown, ...path: (string | number)[]): unknown[] {
  const entries = field(value, ...path);
  assert.ok(Array.isArray(entries));
  return entries;
}
export function parseReport(output: string): unknown {
  return JSON.parse(output);
}

const key = (text: string) => createHash('sha256').update(text).digest('hex');
const supportTarget = key('fixed-target');
const window = { start: 100, end: 200 };
const counts = (input: number | null, cachedInput: number | null, output: number | null): Counts =>
  ({ input, cachedInput, output, reasoning: null });

function makeRecord(id = 'job-one', input = 100, output = 20, arm: Arm = 'A'): Sample {
  const work = newWork(id, {}, 100);
  reserve(work, { id: 'parent', role: 'parent', agent: 'team-lead' }, 105);
  settle(work, 'parent', 'completed', 140);
  return { project: key('project-example'), work, measurement: {
    inventoryComplete: true, category: 'product', difficulty: 'bounded', arm,
    acceptedAt: 145, acceptedTarget: supportTarget, match: key(id + '-match'),
    interventions: 0, transcriptions: 0,
    quality: { requiredChecks: 'passed', followupMs: 1000, regressions: 0, reopened: 0,
      incorrectDecisions: 0, severity: 'none' },
    attempts: [{ id: 'parent', verified: true, modelEvidence: key(id + '-turn'),
      model: 'gpt-6.2-sol', effort: arm === 'A' ? 'xhigh' : 'high', speed: 'standard',
      targetId: supportTarget, activeMs: 20, waitingMs: 15,
      usage: { source: 'codex-turn', scope: 'exclusive', mode: 'events', complete: true,
        rows: [{ id: key(id + '-usage'), at: 130, counts: counts(input, Math.floor(input * 0.8), output) }] } }],
  } satisfies InitialMetadata };
}

function addFailure(record: Sample) {
  reserve(record.work, { id: 'worker-try', role: 'worker', agent: 'failed-worker' }, 110);
  settle(record.work, 'worker-try', 'failed', 135);
  record.measurement.attempts.push({
    id: 'worker-try', parent: 'parent', rework: 'reinvestigation', targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
      rows: [{ id: key(record.work.workId + '-worker-usage'), at: 125, counts: counts(20, 0, 10) }] },
  });
}

const input = <T extends Pick<Sample, 'work' | 'project'>>(records: T[], period = window) =>
  ({ schemaVersion: 1 as const, scopeId: key('all-team'), period, inventoryComplete: true, records });

const plan: ComparisonPlan = { base: 'A', candidate: 'B', minPairs: 2, followupMs: 1000 };
const comparisonInput = (records: PartialSample[], comparison: ComparisonPlan) => ({ ...input(records), comparison });

function matched() {
  const pairs = [
    makeRecord('a-1', 80, 20), makeRecord('b-1', 56, 14, 'B'),
    makeRecord('a-2', 80, 20), makeRecord('b-2', 56, 14, 'B'),
  ];
  pairs[1].measurement.match = pairs[0].measurement.match;
  for (const record of pairs.slice(2)) record.measurement.match = key('match-two');
  return pairs;
}

function operational(id: string, inputTokens?: number, outputTokens?: number) {
  const record = makeRecord(id, inputTokens, outputTokens);
  delete record.measurement.arm;
  delete record.measurement.match;
  record.measurement.acceptedTarget = key('target-' + id);
  record.measurement.attempts[0].targetId = record.measurement.acceptedTarget;
  return record;
}

export { key, supportTarget, window, counts, makeRecord, addFailure, input, plan, comparisonInput, matched, operational };
