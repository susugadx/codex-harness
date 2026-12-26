import { closeSync, fstatSync, lstatSync, openSync, readSync, renameSync, writeFileSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { unlinkedPath } from './target.mjs';
import { digest, ledgerRecord, validId } from './work-trials.mjs';

export interface CheckRun {
  workId: string;
  attempt: string;
  owner: string;
  generation: string;
  targetId: string;
}

const states = ['running', 'passed', 'failed', 'held', 'unknown'] as const;
export interface CheckProgress {
  phase: string;
  state: typeof states[number];
  reason?: string;
}

type Snapshot = CheckRun & CheckProgress & { updatedAt: number };
type Observation = { status: 'observed'; last: Snapshot } | {
  status: 'other-target' | 'other-owner' | 'other-attempt' | 'other-generation' |
    'missing' | 'updating' | 'unknown';
};

function locations(directory: string) {
  const root = unlinkedPath(directory, { kind: 'directory' });
  return { file: join(root, 'check-status.json'), pending: join(root, 'check-status.pending') };
}

function validRun(run: Record<string, unknown>): run is Record<string, unknown> & CheckRun {
  return validId(run.workId) && validId(run.attempt) && validId(run.owner) &&
    validId(run.generation) && digest(run.targetId);
}

function snapshot(data: unknown): Snapshot {
  if (!ledgerRecord(data)) throw new Error('invalid check status');
  const { workId, attempt, owner, generation, targetId, phase, state, reason, updatedAt } = data;
  if (!validRun(data) ||
      !validId(phase) || typeof state !== 'string' || !states.some(value => value === state) ||
      (reason !== undefined && !validId(reason)) || typeof updatedAt !== 'number' ||
      !Number.isSafeInteger(updatedAt) || updatedAt < 0 || updatedAt > Date.now())
    throw new Error('invalid check status');
  const result = { workId: data.workId, attempt: data.attempt, owner: data.owner,
    generation: data.generation, targetId: data.targetId, phase,
    state: state as CheckProgress['state'], updatedAt, ...(reason === undefined ? {} : { reason }) };
  if (!isDeepStrictEqual(data, result)) throw new Error('unexpected check status fields');
  return result;
}

function regular(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n || !stat.ino || stat.size > 4096n))
    throw new Error('invalid check status file');
  return stat;
}

// 単独の実行者が発行する。中断した一時物を次の発行で削除しない。
export function publishCheckStatus(directory: string, run: CheckRun, progress: CheckProgress) {
  const { file, pending } = locations(directory);
  const { phase, state, reason } = progress;
  const row = snapshot({ ...run, phase, state, ...(reason === undefined ? {} : { reason }), updatedAt: Date.now() });
  regular(file);
  writeFileSync(pending, JSON.stringify(row), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(pending, file);
}

// 原本・実行プロセスには問い合わせず、同じファイルを読み終えた時点の観測だけを返す。
export function readCheckStatus(directory: string, expected: CheckRun): Observation {
  try {
    if (!validRun({ ...expected })) return { status: 'unknown' };
    const { file, pending } = locations(directory);
    if (regular(pending)) return { status: 'updating' };
    const before = regular(file);
    if (!before) return { status: 'missing' };
    const same = (stat?: BigIntStats) => stat?.dev === before.dev && stat.ino === before.ino &&
      stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
    const fd = openSync(file, 'r');
    const bytes = Buffer.alloc(Number(before.size));
    try {
      if (!same(fstatSync(fd, { bigint: true })) ||
          readSync(fd, bytes) !== bytes.length) return { status: 'unknown' };
    } finally { closeSync(fd); }
    const last = snapshot(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    if (regular(pending)) return { status: 'updating' };
    if (!same(regular(file)) || last.workId !== expected.workId) return { status: 'unknown' };
    if (last.attempt !== expected.attempt) return { status: 'other-attempt' };
    if (last.owner !== expected.owner) return { status: 'other-owner' };
    if (last.targetId !== expected.targetId) return { status: 'other-target' };
    if (last.generation !== expected.generation) return { status: 'other-generation' };
    return { status: 'observed', last };
  } catch { return { status: 'unknown' }; }
}
