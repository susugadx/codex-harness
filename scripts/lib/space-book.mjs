import { lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { sha256, unlinkedPath } from './target.mjs';
import { digest, validId } from './work-trials.mjs';
import { validMemoryPlan } from './space-memory.mjs';

export const spaceRoot = () => process.platform === 'win32' ?
  join(os.homedir(), 'AppData', 'Local', 'codex-harness-space-v1') : null;

const maxBytes = 8 * 1024 ** 2;
export const fingerprint = object => sha256(JSON.stringify(object));

export function requireSpace(condition) {
  if (!condition) throw new Error('space check failed');
}

export function identity(file, kind) {
  const stat = lstatSync(unlinkedPath(file, { kind }), { bigint: true });
  return identify(stat, kind);
}

export function identify(stat, kind) {
  requireSpace(stat.ino > 0n && (kind !== 'file' || stat.nlink === 1n));
  return { volume: String(stat.dev), index: String(stat.ino), born: String(stat.birthtimeNs) };
}

export function smallFile(file) {
  identity(file, 'file');
  requireSpace(lstatSync(file).size <= maxBytes);
}

export function serialize(root, reservations) {
  const data = { version: 1, root: identity(root, 'directory'), reservations };
  const text = JSON.stringify({ data, checksum: fingerprint(data) });
  // 旧行は 4 KiB のまま。新行は開始・再開・直前・終了のメモリ記録に各 512 バイトを加算。
  let budget = Buffer.byteLength(text);
  for (const row of reservations) {
    if (row.active || (row.scratch && row.scratch.phase !== 'removed')) {
      const capacity = Object.hasOwn(row, 'memoryBytes') ? 6144 : 4096;
      budget += Math.max(0, capacity - Buffer.byteLength(JSON.stringify(row)));
    }
  }
  requireSpace(budget <= maxBytes);
  return text;
}

export function validate(rows) {
  const generations = new Set(), active = new Set();
  for (const row of rows) {
    requireSpace(digest(row.ledger) && digest(row.owner) && digest(row.generation) && !generations.has(row.generation) &&
      validId(row.workId) && validId(row.attempt) && typeof row.volume === 'string' &&
      /^\d+$/.test(row.volume) && ['windows', 'wsl'].includes(row.system) &&
      Number.isSafeInteger(row.bytes) && row.bytes > 0 && typeof row.active === 'boolean' &&
      (!Object.hasOwn(row, 'memoryBytes') || validMemoryPlan(row.memoryBytes)));
    generations.add(row.generation);
    if (row.active) {
      requireSpace(!active.has(row.owner));
      active.add(row.owner);
    }
    if (row.scratch) requireSpace(['creating', 'ready', 'deleting', 'removed'].includes(row.scratch.phase));
  }
}

export function readBook(dir) {
  const file = join(dir, 'space.json');
  smallFile(file);
  const original = readFileSync(file, 'utf8');
  const rows = JSON.parse(original).data.reservations;
  requireSpace(Array.isArray(rows) && original === serialize(dir, rows));
  validate(rows);
  return { original, rows };
}

// parent.lock 中なのでこの台帳の開始・解放は確定できない。
// space.lock は逆順で取らず、原子的に公開された予約簿だけを参照する。
export function checkLedgerGrowth(directory, serialized) {
  if (process.platform !== 'win32' || Buffer.byteLength(serialized) <= maxBytes) return;
  const root = spaceRoot();
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  const { rows } = readBook(unlinkedPath(root, { kind: 'directory' }));
  const ledger = fingerprint(identity(directory, 'directory'));
  if (rows.some(row => row.active && row.ledger === ledger))
    throw Object.assign(new Error('end active space reservations before retrying ledger update'),
      { code: 'SPACE_RESERVATIONS_ACTIVE' });
}
