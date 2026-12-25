import { randomBytes } from 'node:crypto';
import { statfsSync, statSync } from 'node:fs';
import { release } from 'node:os';
import { spaceLevel } from './space-level.mjs';
import { memoryPressure, validMemoryPlan } from './space-memory.mjs';
import { compareReservations, type ReservationComparison } from './space-comparison.mjs';
import { initialize, requireSpace, withReservations, withTrial } from './space-store.mjs';
import { manageScratch } from './space-scratch.mjs';
import { windowsOperation } from './space-windows.mjs';
import { ledgerRecord } from './work-trials.mjs';
import type { Reservation } from './space-book.mjs';

type Measure = (drive: unknown, withMemory: boolean) => { volume: string; freeBytes: unknown; memory?: unknown };
interface Options {
  root: string | null;
  measure?: Measure;
  observeComparison?: (comparison: ReservationComparison) => unknown;
}
export type Snapshot = ReturnType<typeof snapshot>;
export type Report = ReturnType<typeof evaluate>['report'];

export function observeGuest() {
  requireSpace(process.platform === 'linux' && /microsoft/i.test(release()));
  const fs = statfsSync('.', { bigint: true });
  const freeBytes = Number(fs.bavail * fs.bsize);
  requireSpace(Number.isSafeInteger(freeBytes) && freeBytes >= 0);
  return { freeBytes, observed: Date.now() };
}

function validFreeBytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function measureDrive(drive: unknown, withMemory = false) {
  requireSpace(process.platform === 'win32' && typeof drive === 'string' && /^[A-Z]$/.test(drive));
  const identify = () => String(statSync(drive + ':\\', { bigint: true }).dev);
  const volume = identify();
  const measure = (memory: boolean) => {
    try { return windowsOperation('Measure', { drive, memory }); }
    catch { return null; }
  };
  // CIM のタイムアウトや不完全な応答ではディスク単独で取り直し、前の応答と混ぜない。
  const result = withMemory ? measure(true) : null;
  const { freeBytes, memory } = ledgerRecord(result) && validFreeBytes(result.freeBytes) ? result :
    { freeBytes: measure(false), memory: null };
  requireSpace(identify() === volume);
  return { volume, freeBytes, memory };
}

function pressure(freeBytes: number | null, others: Reservation[] | null, bytes: number) {
  const reservedBytes = others?.reduce((sum, r) => sum + r.bytes, 0) ?? null;
  const estimate = spaceLevel(freeBytes, reservedBytes, bytes);
  return { freeBytes, reservedBytes, plannedBytes: bytes, ...estimate };
}

// WSL の予約はホストでも計上する。ゲストを別名で呼び分けても重複使用しないよう全 WSL 分を引く。
function evaluate(host: Snapshot, rows: Reservation[], current: Reservation | null, system: Reservation['system'],
  bytes: number, observation: unknown, memoryBytes: number | undefined) {
  const others = rows.filter(r => r.active && r !== current);
  const shared = host.volume === null ? null : others.filter(r => r.volume === host.volume);
  const windows = pressure(host.freeBytes, shared, bytes);
  const report: { windows: typeof windows; wsl?: typeof windows; memory?: ReturnType<typeof memoryPressure> } = { windows };
  const guests = others.filter(r => r.system === 'wsl');
  if (system === 'wsl') {
    const now = Date.now();
    const recent = ledgerRecord(observation) && typeof observation.observed === 'number' &&
      Number.isSafeInteger(observation.observed) && observation.observed <= now && now - observation.observed <= 30000;
    report.wsl = pressure(recent && validFreeBytes(observation.freeBytes) ? observation.freeBytes : null, guests, bytes);
  }
  const levels = [windows.level, report.wsl?.level];
  let reason = null;
  if (levels.includes('unknown')) reason = 'unknown';
  else if (levels.includes('recover')) reason = 'recover';
  else if (levels.includes('hold')) reason = 'hold';
  else if ((windows.level === 'limit' && shared?.length) || (report.wsl?.level === 'limit' && guests.length))
    reason = 'parallel';
  if (memoryBytes !== undefined) {
    report.memory = memoryPressure(host.memory, others, memoryBytes);
    // check と解放後の観測ではディスク判定を維持する。どちらも開始許可にはならない。
    if (bytes > 0) reason ??= report.memory.reason;
  } else if (bytes > 0 && others.some(r => r.memoryBytes !== undefined)) {
    reason ??= 'memory-unknown';
  }
  return { report: { ...report, reason, allowed: reason === null, lightAllowed: true }, others };
}

function snapshot(measure: Measure, drive: unknown, withMemory = false) {
  try {
    const { volume, freeBytes, memory } = measure(drive, withMemory);
    requireSpace(typeof volume === 'string' && /^\d+$/.test(volume));
    return { volume, memory, freeBytes: validFreeBytes(freeBytes) ? freeBytes : null };
  } catch { return { volume: null, freeBytes: null }; }
}

function checkLength(bytes: number) {
  if (bytes > 2 * 1024 ** 2) throw Object.assign(new Error('input limit'), { code: 'INPUT_LIMIT' });
}

function checkKeys(input: object, keys: string[]) {
  requireSpace(Object.keys(input).every(key => keys.includes(key)));
}

// 通知の取得・実行も比較計算も両方の排他を解いてから行う。失敗時に予約操作を再試行させない。
function notifyComparison(options: Options, compare?: () => ReservationComparison) {
  try {
    const observe = options.observeComparison;
    if (compare && observe) void Promise.resolve(observe(compare())).catch(() => {});
  } catch { /* 比較は欠測。予約操作の成否と分ける。 */ }
}

export function spaceCommand(options: Options, command: string,
  directory?: string | null, input?: unknown) {
  const { root, measure = measureDrive } = options;
  if (command === 'observe-wsl') return observeGuest();
  requireSpace(root !== null);
  if (command === 'init') {
    // 実行ポリシーの名前から推定せず、作成前に実際の計測経路を通す。
    if (process.platform === 'win32' && snapshot(measure, root[0].toUpperCase()).freeBytes === null)
      throw Object.assign(new Error('measurement unavailable'), { code: 'MEASUREMENT_UNAVAILABLE' });
    return initialize(root);
  }
  const common = ['workId', 'attempt', 'drive', 'observation'];
  let compare: (() => ReservationComparison) | undefined;
  const result = withReservations(root, (rows, save) => {
    requireSpace(ledgerRecord(input));
    if (command === 'check') {
      checkKeys(input, ['drive', 'system', 'observation']);
      requireSpace(input.system === 'windows' || input.system === 'wsl');
      const host = snapshot(measure, input.drive, true);
      const { report } = evaluate(host, rows, null, input.system, 0, input.observation, 0);
      const active = host.volume === null ? null : rows.filter(r => r.active && r.volume === host.volume).length;
      return { ...report, active, interrupted: rows.filter(r =>
        r.scratch && (r.scratch.phase === 'creating' || r.scratch.phase === 'deleting')).length };
    }
    requireSpace(typeof directory === 'string');
    return withTrial(directory, input, save, context => {
      const { owner, trial, work } = context;
      const mine = rows.filter(r => r.owner === owner);
      const current = mine.find(r => r.active);
      if (command === 'status') {
        checkKeys(input, ['workId', 'attempt']);
        return { reservations: mine.map(({ generation, active, bytes, memoryBytes, system, volume, scratch, start, resume, before, after }) =>
          ({ generation, active, bytes, memoryBytes, system, volume, scratch, start, resume, before, after })) };
      }
      const creating = command === 'start';
      const row = creating ? null : mine.find(r => r.generation === input.generation);
      requireSpace(creating ? !current : row);
      const plan = row ?? input;
      const { system, bytes } = plan;
      const withMemory = Object.hasOwn(plan, 'memoryBytes');
      const { memoryBytes } = plan;
      requireSpace((!withMemory && memoryBytes === undefined) || validMemoryPlan(memoryBytes));
      const host = snapshot(measure, input.drive, withMemory && command !== 'plan' && command !== 'apply');
      if (row) requireSpace(host.volume !== null && row.volume === host.volume);
      requireSpace((system === 'windows' || system === 'wsl') && typeof bytes === 'number' &&
        Number.isSafeInteger(bytes) && bytes > 0);
      if (command === 'end') {
        checkKeys(input, [...common, 'generation', 'stopped']);
        requireSpace(row && row.active && input.stopped === true);
        row.active = false;
        const { report: after } = evaluate(host, rows, null, system, 0, input.observation, withMemory ? 0 : undefined);
        row.after = after;
        return { released: true, start: row.start, resume: row.resume, before: row.before, after,
          candidate: !!row.scratch && row.scratch.phase === 'ready' };
      }
      const { report, others } = evaluate(host, rows, row ?? null, system, bytes, input.observation, memoryBytes);
      if (command === 'generate' || command === 'plan' || command === 'apply') {
        requireSpace(row && (command === 'generate' || !current));
        checkKeys(input, ['workId', 'attempt', 'drive', 'generation', ...(command === 'generate' ?
          ['size'] : ['evidence', 'confirmation', ...(command === 'apply' ? ['approval'] : [])])]);
        if (command === 'generate') row.before = report;
        // 承認を付けた最小の入力が上限を超える計画は発行しない。
        if (command === 'plan') checkLength(Buffer.byteLength(JSON.stringify({ ...input, approval: '0'.repeat(64) })));
        return manageScratch({ command, root, row, input, context, report, save, host,
          remeasure: () => snapshot(measure, input.drive) });
      }
      requireSpace(creating || ((command === 'resume' || command === 'before') && row && row.active &&
        (!row.scratch || row.scratch.phase === 'ready')));
      checkKeys(input, [...common, ...(creating ? ['system', 'bytes', 'memoryBytes'] : ['generation'])]);
      requireSpace(['running', 'completed'].includes(trial.state) &&
        (work.deadline === null || Date.now() < Number(work.deadline)));
      // others は今回の追加前に自己世代を除いた配列。別時点の予約簿や空きを読み直さない。
      if (withMemory) compare = () => compareReservations(report, others);
      if (row && (command === 'resume' || command === 'before')) row[command] = report;
      if (!report.allowed) return report;
      if (row) return { ...report, generation: row.generation };
      requireSpace(host.volume !== null);
      const generation = randomBytes(32).toString('hex');
      rows.push({ owner, ledger: context.ledger, workId: work.workId, attempt: trial.id, generation, system, bytes,
        ...(withMemory ? { memoryBytes } : {}), volume: host.volume, active: true, start: report, resume: null, before: null });
      return { ...report, generation };
    });
  }, { statusOnly: command === 'status' });
  if (compare) notifyComparison(options, compare);
  return result;
}

async function readInput(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    requireSpace(Buffer.isBuffer(chunk));
    bytes += chunk.length;
    checkLength(bytes);
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export async function runSpace(options: Options) {
  try {
    const [command, directory] = process.argv.slice(2);
    const noInput = ['init', 'observe-wsl'].includes(command);
    if (process.argv.length !== (noInput || command === 'check' ? 3 : 4)) throw new Error();
    const result = spaceCommand(options, command, directory, noInput ? {} : await readInput());
    console.log(JSON.stringify(result));
    if ('allowed' in result && result.allowed === false) process.exitCode = 2;
  } catch (error) {
    const code = ledgerRecord(error) ? error.code : undefined;
    const failure: { allowed: false; lightAllowed: true; reason: string; hint?: string } =
      { allowed: false, lightAllowed: true, reason: 'unverified' };
    if (code === 'EEXIST') failure.reason = 'busy-or-existing';
    if (code === 'PENDING_SAVE') failure.reason = 'pending-save';
    if (code === 'INPUT_LIMIT') failure.reason = 'input-limit';
    if (code === 'EVIDENCE_REQUIRED') {
      failure.reason = 'evidence-required';
      failure.hint = '終了時の台帳かそのダイジェスト、検査・所見処置、レビュー済みの先端と受入対象の一致を確認してください。';
    }
    if (code === 'MEASUREMENT_UNAVAILABLE') {
      failure.reason = 'measurement-unavailable';
      failure.hint = '固定ドライブと Program Files 配下の PowerShell 7.4 以上、現行ポリシーでの SpaceScratch.ps1 の実行可否を確認してください。';
    }
    console.log(JSON.stringify(failure));
    process.exitCode = 1;
  }
}
