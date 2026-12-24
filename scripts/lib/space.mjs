import { randomBytes } from 'node:crypto';
import { statfsSync, statSync } from 'node:fs';
import { release } from 'node:os';
import { spaceLevel } from './space-level.mjs';
import { memoryPressure, validMemoryPlan } from './space-memory.mjs';
import { initialize, requireSpace, withReservations, withTrial } from './space-store.mjs';
import { manageScratch } from './space-scratch.mjs';
import { windowsOperation } from './space-windows.mjs';

export function observeGuest() {
  requireSpace(process.platform === 'linux' && /microsoft/i.test(release()));
  const fs = statfsSync('.', { bigint: true });
  const freeBytes = Number(fs.bavail * fs.bsize);
  requireSpace(Number.isSafeInteger(freeBytes) && freeBytes >= 0);
  return { freeBytes, observed: Date.now() };
}

function validFreeBytes(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function measureDrive(drive, withMemory = false) {
  requireSpace(process.platform === 'win32' && typeof drive === 'string' && /^[A-Z]$/.test(drive));
  const identify = () => String(statSync(drive + ':\\', { bigint: true }).dev);
  const volume = identify();
  const measure = memory => {
    try { return windowsOperation('Measure', { drive, memory }); }
    catch { return null; }
  };
  // CIM のタイムアウトや不完全な応答ではディスク単独で取り直し、前の応答と混ぜない。
  const result = withMemory ? measure(true) : null;
  const { freeBytes, memory } = validFreeBytes(result?.freeBytes) ? result :
    { freeBytes: measure(false), memory: null };
  requireSpace(identify() === volume);
  return { volume, freeBytes, memory };
}

function pressure(freeBytes, others, bytes) {
  const reservedBytes = others?.reduce((sum, r) => sum + r.bytes, 0) ?? null;
  const estimate = spaceLevel(freeBytes, reservedBytes, bytes);
  return { freeBytes, reservedBytes, plannedBytes: bytes, ...estimate };
}

// WSL の予約はホストでも計上する。ゲストを別名で呼び分けても重複使用しないよう全 WSL 分を引く。
function evaluate(host, rows, current, system, bytes, observation, memoryBytes) {
  const others = rows.filter(r => r.active && r !== current);
  const shared = host.volume === null ? null : others.filter(r => r.volume === host.volume);
  const windows = pressure(host.freeBytes, shared, bytes);
  const report = { windows };
  const guests = others.filter(r => r.system === 'wsl');
  if (system === 'wsl') {
    const now = Date.now();
    const recent = Number.isSafeInteger(observation?.observed) &&
      observation.observed <= now && now - observation.observed <= 30000;
    const measured = recent && Number.isSafeInteger(observation.freeBytes) && observation.freeBytes >= 0;
    report.wsl = pressure(measured ? observation.freeBytes : null, guests, bytes);
  }
  const levels = Object.values(report).map(r => r.level);
  let reason = null;
  if (levels.includes('unknown')) reason = 'unknown';
  else if (levels.includes('recover')) reason = 'recover';
  else if (levels.includes('hold')) reason = 'hold';
  else if ((windows.level === 'limit' && shared.length) || (report.wsl?.level === 'limit' && guests.length))
    reason = 'parallel';
  if (memoryBytes !== undefined) {
    report.memory = memoryPressure(host.memory, others, memoryBytes);
    // check と解放後の観測ではディスク判定を維持する。どちらも開始許可にはならない。
    if (bytes > 0) reason ??= report.memory.reason;
  } else if (bytes > 0 && others.some(r => r.memoryBytes !== undefined)) {
    reason ??= 'memory-unknown';
  }
  return { ...report, reason, allowed: reason === null, lightAllowed: true };
}

function snapshot(measure, drive, withMemory = false) {
  try {
    const { volume, freeBytes, memory } = measure(drive, withMemory);
    requireSpace(typeof volume === 'string' && /^\d+$/.test(volume));
    return { volume, memory, freeBytes: validFreeBytes(freeBytes) ? freeBytes : null };
  } catch { return { volume: null, freeBytes: null }; }
}

function checkLength(bytes) {
  if (bytes > 2 * 1024 ** 2) throw Object.assign(new Error('input limit'), { code: 'INPUT_LIMIT' });
}

function checkKeys(input, keys) {
  requireSpace(Object.keys(input).every(key => keys.includes(key)));
}

export function spaceCommand({ root, measure = measureDrive }, command, directory, input) {
  if (command === 'init') {
    // 実行ポリシーの名前から推定せず、作成前に実際の計測経路を通す。
    if (process.platform === 'win32' && snapshot(measure, root[0].toUpperCase()).freeBytes === null)
      throw Object.assign(new Error('measurement unavailable'), { code: 'MEASUREMENT_UNAVAILABLE' });
    return initialize(root);
  }
  if (command === 'observe-wsl') return observeGuest();
  const common = ['workId', 'attempt', 'drive', 'observation'];
  return withReservations(root, (rows, save) => {
    if (command === 'check') {
      checkKeys(input, ['drive', 'system', 'observation']);
      requireSpace(['windows', 'wsl'].includes(input.system));
      const host = snapshot(measure, input.drive, true);
      const report = evaluate(host, rows, null, input.system, 0, input.observation, 0);
      const active = host.volume === null ? null : rows.filter(r => r.active && r.volume === host.volume).length;
      return { ...report, active, interrupted: rows.filter(r =>
        ['creating', 'deleting'].includes(r.scratch?.phase)).length };
    }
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
      const plan = creating ? input : row;
      const { system, bytes, memoryBytes } = plan;
      const withMemory = Object.hasOwn(plan, 'memoryBytes');
      requireSpace(!withMemory || validMemoryPlan(memoryBytes));
      const host = snapshot(measure, input.drive, withMemory && command !== 'plan' && command !== 'apply');
      if (row) requireSpace(host.volume !== null && row.volume === host.volume);
      requireSpace(['windows', 'wsl'].includes(system) && Number.isSafeInteger(bytes) && bytes > 0);
      if (command === 'end') {
        checkKeys(input, [...common, 'generation', 'stopped']);
        requireSpace(row.active && input.stopped === true);
        row.active = false;
        row.after = evaluate(host, rows, null, system, 0, input.observation, withMemory ? 0 : undefined);
        return { released: true, start: row.start, resume: row.resume, before: row.before, after: row.after,
          candidate: row.scratch?.phase === 'ready' };
      }
      const report = evaluate(host, rows, row, system, bytes, input.observation, memoryBytes);
      if (['generate', 'plan', 'apply'].includes(command)) {
        requireSpace(command === 'generate' || !current);
        checkKeys(input, ['workId', 'attempt', 'drive', 'generation', ...(command === 'generate' ?
          ['size'] : ['evidence', 'confirmation', ...(command === 'apply' ? ['approval'] : [])])]);
        if (command === 'generate') row.before = report;
        // 承認を付けた最小の入力が上限を超える計画は発行しない。
        if (command === 'plan') checkLength(Buffer.byteLength(JSON.stringify({ ...input, approval: '0'.repeat(64) })));
        return manageScratch({ command, root, row, input, context, report, save, host,
          remeasure: () => snapshot(measure, input.drive) });
      }
      requireSpace(creating || (['resume', 'before'].includes(command) && row.active &&
        (!row.scratch || row.scratch.phase === 'ready')));
      checkKeys(input, [...common, ...(creating ? ['system', 'bytes', 'memoryBytes'] : ['generation'])]);
      requireSpace(['running', 'completed'].includes(trial.state) &&
        (work.deadline === null || Date.now() < work.deadline));
      if (!creating) row[command] = report;
      if (!report.allowed) return report;
      if (!creating) return { ...report, generation: row.generation };
      const generation = randomBytes(32).toString('hex');
      rows.push({ owner, ledger: context.ledger, workId: work.workId, attempt: trial.id, generation, system, bytes,
        ...(withMemory ? { memoryBytes } : {}), volume: host.volume, active: true, start: report, resume: null, before: null });
      return { ...report, generation };
    });
  }, { statusOnly: command === 'status' });
}

async function readInput() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    checkLength(bytes);
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export async function runSpace(options) {
  try {
    const [command, directory] = process.argv.slice(2);
    const noInput = ['init', 'observe-wsl'].includes(command);
    if (process.argv.length !== (noInput || command === 'check' ? 3 : 4)) throw new Error();
    const result = spaceCommand(options, command, directory, noInput ? {} : await readInput());
    console.log(JSON.stringify(result));
    if (result.allowed === false) process.exitCode = 2;
  } catch (error) {
    const failure = { allowed: false, lightAllowed: true, reason: 'unverified' };
    if (error.code === 'EEXIST') failure.reason = 'busy-or-existing';
    if (error.code === 'PENDING_SAVE') failure.reason = 'pending-save';
    if (error.code === 'INPUT_LIMIT') failure.reason = 'input-limit';
    if (error.code === 'EVIDENCE_REQUIRED') {
      failure.reason = 'evidence-required';
      failure.hint = '終了時の台帳かそのダイジェスト、検査・所見処置、レビュー済みの先端と受入対象の一致を確認してください。';
    }
    if (error.code === 'MEASUREMENT_UNAVAILABLE') {
      failure.reason = 'measurement-unavailable';
      failure.hint = '固定ドライブと Program Files 配下の PowerShell 7.4 以上、現行ポリシーでの SpaceScratch.ps1 の実行可否を確認してください。';
    }
    console.log(JSON.stringify(failure));
    process.exitCode = 1;
  }
}
