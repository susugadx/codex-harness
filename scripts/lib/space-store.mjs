import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { windowsOperation } from './space-windows.mjs';
import { sha256, unlinkedPath } from './target.mjs';
import { readLedger, reviewModeOf } from './work.mjs';
import { validId, validStart, validTrialRole, validTrialState } from './work-trials.mjs';
import { fingerprint, identify, identity, readBook, requireSpace, serialize, smallFile, validate } from './space-book.mjs';

export { fingerprint, identity, requireSpace } from './space-book.mjs';

function locked(dir, name, action) {
  const path = join(dir, name);
  const fd = openSync(path, 'wx', 0o600);
  try { return action(); }
  finally { closeSync(fd); unlinkSync(path); }
}

// 台帳の継続条件と同じく、オブジェクトのキー順だけを無視する。
// 承認・証拠・予約簿自体のハッシュには適用しない。
function ownerOf(dir, header, source) {
  return sha256(JSON.stringify([identity(dir, 'directory'), header, source], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value));
}

// この順でのみ二つのロックを取る。仕事の更新中に終了証拠や作成元を読み替えない。
export function withTrial(directory, request, save, action) {
  const dir = unlinkedPath(directory, { kind: 'directory' });
  smallFile(join(dir, 'work.json'));
  return locked(dir, 'parent.lock', () => {
    smallFile(join(dir, 'work.json'));
    const work = readLedger(dir);
    const mode = reviewModeOf(work);
    requireSpace(mode && validId(work.workId) && work.workId === request.workId &&
      validStart(mode, work.start) && Array.isArray(work.attempts));
    const seen = new Set();
    for (const a of work.attempts) {
      requireSpace(validId(a.id) && !seen.has(a.id) && validId(a.agent) && validId(a.task) &&
        validTrialRole(mode, a.role) && validTrialState(a.state) &&
        Number.isSafeInteger(a.started) && a.started >= work.start &&
        (a.state === 'running' ? !Object.hasOwn(a, 'ended') :
          Number.isSafeInteger(a.ended) && a.ended >= a.started) &&
        Array.isArray(a.dependsOn) && a.dependsOn.every(id => seen.has(id)));
      seen.add(a.id);
    }
    const trial = work.attempts.find(a => a.id === request.attempt);
    requireSpace(trial);
    const { attempts, ...header } = work;
    const { state, ended, changes, ...source } = trial;
    const owner = ownerOf(dir, header, source);
    const ledger = fingerprint(identity(dir, 'directory'));
    const result = action({ work, trial, owner, ledger });
    // 試行回収と競合しないよう、両方のロックを保持したまま確定する。
    save();
    return result;
  });
}

// 自動初期化しない。既存の予約簿の欠落と初回作成を区別する。
export function initialize(directory) {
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

function publish(file, pending, original, next) {
  let fd;
  try { fd = openSync(pending, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw pendingSave();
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

export function withReservations(root, action, { statusOnly = false } = {}) {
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
    return interrupted ? { ...result, pendingSave: true } : result;
  });
}
