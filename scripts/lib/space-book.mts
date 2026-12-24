import { lstatSync, readFileSync, type BigIntStats } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { sha256, unlinkedPath } from './target.mjs';
import { digest, ledgerRecord, validId } from './work-trials.mjs';
import { validMemoryPlan } from './space-memory.mjs';

type Kind = 'file' | 'directory';
export type ScratchPhase = 'creating' | 'ready' | 'deleting' | 'removed';

// 予約簿の照合で確定する項目に限る。計測結果や試料の実体は利用時に確かめる。
export interface Reservation {
  ledger: string;
  owner: string;
  generation: string;
  workId: string;
  attempt: string;
  volume: string;
  system: 'windows' | 'wsl';
  bytes: number;
  memoryBytes?: number;
  active: boolean;
  start?: unknown;
  resume?: unknown;
  before?: unknown;
  after?: unknown;
  scratch?: { phase: ScratchPhase } | null | false | 0 | '';
}

export const spaceRoot = () => process.platform === 'win32' ?
  join(os.homedir(), 'AppData', 'Local', 'codex-harness-space-v1') : null;

const maxBytes = 8 * 1024 ** 2;
export const fingerprint = (object: unknown) => sha256(JSON.stringify(object));

export function requireSpace(condition: unknown): asserts condition {
  if (!condition) throw new Error('space check failed');
}

export function identity(file: string, kind: Kind) {
  const stat = lstatSync(unlinkedPath(file, { kind }), { bigint: true });
  return identify(stat, kind);
}

export function identify(stat: BigIntStats, kind: Kind) {
  requireSpace(stat.ino > 0n && (kind !== 'file' || stat.nlink === 1n));
  return { volume: String(stat.dev), index: String(stat.ino), born: String(stat.birthtimeNs) };
}

export function smallFile(file: string) {
  identity(file, 'file');
  requireSpace(lstatSync(file).size <= maxBytes);
}

// 読み取り時には各行を検証する前に、保存時と同じバイト列を組み立てる。
export function serialize(root: string, reservations: readonly { active?: unknown; scratch?: unknown; memoryBytes?: unknown }[]) {
  const data = { version: 1, root: identity(root, 'directory'), reservations };
  const text = JSON.stringify({ data, checksum: fingerprint(data) });
  // 旧行は 4 KiB のまま。新行は開始・再開・直前・終了のメモリ記録に各 512 バイトを加算。
  let budget = Buffer.byteLength(text);
  for (const row of reservations) {
    if (row.active || (row.scratch && (!ledgerRecord(row.scratch) || row.scratch.phase !== 'removed'))) {
      const capacity = Object.hasOwn(row, 'memoryBytes') ? 6144 : 4096;
      budget += Math.max(0, capacity - Buffer.byteLength(JSON.stringify(row)));
    }
  }
  requireSpace(budget <= maxBytes);
  return text;
}

export function validate(rows: unknown[]): asserts rows is Reservation[] {
  const generations = new Set<string>(), active = new Set<string>();
  for (const row of rows) {
    requireSpace(ledgerRecord(row) && digest(row.ledger) && digest(row.owner) && digest(row.generation) && !generations.has(row.generation) &&
      validId(row.workId) && validId(row.attempt) && typeof row.volume === 'string' &&
      /^\d+$/.test(row.volume) && (row.system === 'windows' || row.system === 'wsl') &&
      typeof row.bytes === 'number' && Number.isSafeInteger(row.bytes) && row.bytes > 0 && typeof row.active === 'boolean' &&
      (!Object.hasOwn(row, 'memoryBytes') || validMemoryPlan(row.memoryBytes)));
    generations.add(row.generation);
    if (row.active) {
      requireSpace(!active.has(row.owner));
      active.add(row.owner);
    }
    if (row.scratch) {
      requireSpace(ledgerRecord(row.scratch));
      const { phase } = row.scratch;
      requireSpace(phase === 'creating' || phase === 'ready' || phase === 'deleting' || phase === 'removed');
    }
  }
}

export function readBook(dir: string) {
  const file = join(dir, 'space.json');
  smallFile(file);
  const original = readFileSync(file, 'utf8');
  const parsed: unknown = JSON.parse(original);
  requireSpace(ledgerRecord(parsed) && ledgerRecord(parsed.data));
  const reservations = parsed.data.reservations;
  requireSpace(Array.isArray(reservations) && reservations.every(ledgerRecord));
  const rows: unknown[] = reservations;
  requireSpace(original === serialize(dir, reservations));
  validate(rows);
  return { original, rows };
}

// parent.lock 中なのでこの台帳の開始・解放は確定できない。
// space.lock は逆順で取らず、原子的に公開された予約簿だけを参照する。
export function checkLedgerGrowth(directory: string, serialized: string) {
  if (process.platform !== 'win32' || Buffer.byteLength(serialized) <= maxBytes) return;
  const root = spaceRoot();
  if (!root || !lstatSync(root, { throwIfNoEntry: false })) return;
  const { rows } = readBook(unlinkedPath(root, { kind: 'directory' }));
  const ledger = fingerprint(identity(directory, 'directory'));
  if (rows.some(row => row.active && row.ledger === ledger))
    throw Object.assign(new Error('end active space reservations before retrying ledger update'),
      { code: 'SPACE_RESERVATIONS_ACTIVE' });
}
