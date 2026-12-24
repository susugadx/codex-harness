import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { windowsOperation } from './space-windows.mjs';
import { sha256, sortedJsonHash, unlinkedPath } from './target.mjs';
import { readLedger, reviewModeOf, type LedgerFields } from './work.mjs';
import { ledgerRecord, list, validId, validStart, validTrialRole, validTrialState,
  type KeyedTrial, type TrialState } from './work-trials.mjs';
import { fingerprint, identify, identity, readBook, requireSpace, serialize, smallFile, validate, type Reservation } from './space-book.mjs';

export { fingerprint, identity, requireSpace } from './space-book.mjs';

interface Trial extends KeyedTrial {
  agent: string;
  state: TrialState;
  ended?: number;
  changes?: unknown;
}
export interface TrialContext {
  work: LedgerFields & { workId: string; attempts: Trial[] };
  trial: Trial;
  owner: string;
  ledger: string;
}

function locked<T>(dir: string, name: string, action: () => T) {
  const path = join(dir, name);
  const fd = openSync(path, 'wx', 0o600);
  try { return action(); }
  finally { closeSync(fd); unlinkSync(path); }
}

function checkWork(work: LedgerFields | null, workId: unknown): asserts work is TrialContext['work'] {
  requireSpace(work);
  const mode = reviewModeOf(work);
  requireSpace(mode && validId(work.workId) && work.workId === workId &&
    validStart(mode, work.start) && list(work.attempts));
  const seen = new Set<string>();
  for (const a of work.attempts) {
    requireSpace(ledgerRecord(a) && validId(a.id) && !seen.has(a.id) && validId(a.agent) && validId(a.task) &&
      validTrialRole(mode, a.role) && validTrialState(a.state) &&
      typeof a.started === 'number' && Number.isSafeInteger(a.started) && a.started >= work.start &&
      (a.state === 'running' ? !Object.hasOwn(a, 'ended') :
        typeof a.ended === 'number' && Number.isSafeInteger(a.ended) && a.ended >= a.started) &&
      list(a.dependsOn) && a.dependsOn.every(id => typeof id === 'string' && seen.has(id)));
    seen.add(a.id);
  }
}

// この順でのみ二つのロックを取る。仕事の更新中に終了証拠や作成元を読み替えない。
export function withTrial<T>(directory: string, request: { workId?: unknown; attempt?: unknown },
  save: () => string, action: (context: TrialContext) => T) {
  const dir = unlinkedPath(directory, { kind: 'directory' });
  smallFile(join(dir, 'work.json'));
  return locked(dir, 'parent.lock', () => {
    smallFile(join(dir, 'work.json'));
    const work = readLedger(dir);
    checkWork(work, request.workId);
    const trial = work.attempts.find(a => a.id === request.attempt);
    requireSpace(trial);
    const { attempts, ...header } = work;
    const { state, ended, changes, ...source } = trial;
    const owner = sortedJsonHash([identity(dir, 'directory'), header, source]);
    const ledger = fingerprint(identity(dir, 'directory'));
    const result = action({ work, trial, owner, ledger });
    // 試行回収と競合しないよう、両方のロックを保持したまま確定する。
    save();
    return result;
  });
}

// 自動初期化しない。既存の予約簿の欠落と初回作成を区別する。
export function initialize(directory: string) {
  requireSpace(basename(directory) === 'codex-harness-space-v1');
  const parent = unlinkedPath(dirname(directory), { kind: 'directory' });
  const root = join(parent, 'codex-harness-space-v1');
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(root, 'space.json'), serialize(root, []), { flag: 'wx', flush: true, mode: 0o600 });
  return { initialized: true };
}

function pendingSave() {
  return Object.assign(new Error('pending save'), { code: 'PENDING_SAVE' });
}

function publish(file: string, pending: string, original: string, next: string) {
  let fd;
  try { fd = openSync(pending, 'wx', 0o600); }
  catch (error) {
    if (ledgerRecord(error) && error.code === 'EEXIST') throw pendingSave();
    throw error;
  }
  let created;
  let written = false;
  try {
    try {
      created = identify(fstatSync(fd, { bigint: true }), 'file');
      writeFileSync(fd, next);
      written = true;
      fsyncSync(fd);
    } finally { closeSync(fd); }
    smallFile(pending);
    requireSpace(isDeepStrictEqual(identity(pending, 'file'), created) && readFileSync(pending, 'utf8') === next);
    smallFile(file);
    requireSpace(readFileSync(file, 'utf8') === original);
    renameSync(pending, file);
  } catch (error) {
    // 作成時に控えた実体と書き込み済みの先頭部分を、排他ハンドルで再確認する。
    try {
      requireSpace(created && isDeepStrictEqual(identity(pending, 'file'), created));
      const size = lstatSync(pending).size;
      const bytes = Buffer.from(next);
      requireSpace(written ? size === bytes.length : size <= bytes.length);
      smallFile(file);
      requireSpace(windowsOperation('DiscardPending', { store: sha256(original), identity: created,
        size, hash: sha256(bytes.subarray(0, size)) }, dirname(file)) === true);
    } catch { throw pendingSave(); }
    throw error;
  }
}

export function withReservations<T extends object>(root: string, action: (rows: Reservation[], save: () => string) => T,
  { statusOnly = false } = {}): T & { pendingSave?: true } {
  const dir = unlinkedPath(root, { kind: 'directory' });
  return locked(dir, 'space.lock', () => {
    const file = join(dir, 'space.json');
    const pending = join(dir, 'space.pending');
    const interrupted = !!lstatSync(pending, { throwIfNoEntry: false });
    if (interrupted && !statusOnly) throw pendingSave();
    let { original, rows } = readBook(dir);
    const save = () => {
      validate(rows);
      const next = serialize(dir, rows);
      if (next === original) return sha256(original);
      requireSpace(!statusOnly);
      publish(file, pending, original, next);
      original = next;
      return sha256(next);
    };
    const result = action(rows, save);
    return interrupted ? { ...result, pendingSave: true as const } : result;
  });
}
