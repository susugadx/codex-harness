import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fingerprint, smallFile } from './space-book.mjs';
import { withReservations, withTrial } from './space-store.mjs';
import { sha256, unlinkedPath } from './target.mjs';
import { finish } from './work.mjs';
import { digest, ledgerRecord, validId } from './work-trials.mjs';

type Fields = Record<string, unknown>;
type Reservation = { ledger: string; active: boolean; scratch?: { phase: string } };
type Context = {
  work: { attempts: { agent: string }[] };
  trial: { agent: string; role: string; state: string };
  ledger: string;
};

class Hold extends Error {}

function requireCheck(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Hold(reason);
}

function fields(value: unknown, names: string[], reason: string): asserts value is Fields {
  requireCheck(ledgerRecord(value) && Object.keys(value).length === names.length &&
    names.every(name => Object.hasOwn(value, name)), reason);
}

const present = (file: string) => !!lstatSync(file, { throwIfNoEntry: false });
const thread = (id: unknown): id is string => typeof id === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);

function read(file: string, limit: number): unknown {
  smallFile(file);
  requireCheck(lstatSync(file).size <= limit, 'unverified-file');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)));
}

// 再開の追跡中には終了扱いしない。表示は親のロック外でも変更される。
function checkResume(dir: string, completed: Fields) {
  for (const name of ['continuation.pending', 'continuation.started', 'continuation.json'])
    requireCheck(!present(join(dir, name)), 'resume-tracked');
  const path = join(dir, 'dashboard-current.json');
  if (!present(path)) return null;
  const display = read(path, 2 * 1024 ** 2);
  requireCheck(ledgerRecord(display) && display.hold == null && digest(display.targetId) &&
    Number.isSafeInteger(display.reviewRound) && Number(display.reviewRound) > 0 &&
    display.targetId === completed.targetId && isHead(display.head) && display.head === completed.head, 'dashboard-hold');
  return fingerprint(display);
}

const isHead = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

function checkFinish({ evidence, confirmation }: Fields, { work }: Context) {
  const proof = ['merged', 'accepted', 'collected', 'retained', 'unused'];
  fields(confirmation, ['head', ...proof], 'acceptance-required');
  requireCheck(isHead(confirmation.head) && proof.every(name => digest(confirmation[name])), 'acceptance-required');
  requireCheck(ledgerRecord(evidence) && !Object.hasOwn(evidence, 'work') &&
    evidence.workDigest === fingerprint(work) && ledgerRecord(evidence.reviews) &&
    evidence.reviews.head === confirmation.head && Array.isArray(evidence.findingDispositions) &&
    Array.isArray(evidence.outstanding) && !evidence.outstanding.length,
    'finish-required');
  requireCheck(finish({ ...evidence, work }).status === '技術完了・受け入れ待ち', 'finish-required');
  return { head: confirmation.head, targetId: evidence.targetId, workDigest: evidence.workDigest,
    evidence: fingerprint(evidence), confirmation };
}

function checkChild(input: Fields, { trial, work }: Context) {
  const { live, workId, attempt, child, parent } = input;
  const { agent, role, state } = trial;
  requireCheck(role !== 'parent' && state === 'completed' &&
    work.attempts.filter(a => a.agent === agent).length === 1, 'trial-unavailable');
  const absent = ['children', 'dependencies', 'pending', 'reuse'];
  fields(live, ['actor', 'matches', 'capability', 'execution', 'writing', 'archive', 'inventory', ...absent],
    'inspection-required');
  requireCheck(live.capability === 'official-child-archive', 'unsupported');
  // 起動記録・現況の照合結果は一件だけ。台帳上の担当名だけでは会話を選べない。
  requireCheck(live.actor === parent && digest(live.inventory) &&
    isDeepStrictEqual(live.matches, [{ workId, attempt, agent, role, parent, child, kind: 'subagent' }]),
    'identity-unverified');
  requireCheck(live.execution === 'finished' && live.writing === 'stopped' && live.archive === 'open' &&
    absent.every(name => Array.isArray(live[name]) && live[name].length === 0), 'still-needed');
  return { agent, role, inventory: live.inventory };
}

const metrics = ['mcp', 'committedBytes', 'privateResidentBytes'] as const;
const preserved = ['history', 'review', 'otherWork'] as const;

// 欠測は null のまま記録する。計測値の変化から操作の成否を推測しない。
function observation(value: unknown, child: unknown) {
  fields(value, ['child', 'scope', 'proof', ...metrics, ...preserved], 'observation-required');
  requireCheck(value.child === child && digest(value.scope) && digest(value.proof), 'observation-required');
  const measure = (key: typeof metrics[number]) => {
    const n = value[key];
    requireCheck(n === null || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0), 'invalid-measurement');
    return n;
  };
  const reference = (key: typeof preserved[number]) => {
    const ref = value[key];
    requireCheck(ref === null || digest(ref), 'invalid-reference');
    return ref;
  };
  return { child, scope: value.scope, proof: value.proof, mcp: measure('mcp'),
    committedBytes: measure('committedBytes'), privateResidentBytes: measure('privateResidentBytes'),
    history: reference('history'), review: reference('review'), otherWork: reference('otherWork') };
}

type Observation = ReturnType<typeof observation>;

function compare(before: Observation, after: Observation) {
  const comparable = before.scope === after.scope && before.proof !== after.proof;
  const difference = (key: typeof metrics[number]) => {
    const a = before[key], b = after[key];
    return comparable && a !== null && b !== null ? b - a : null;
  };
  const unchanged = (key: typeof preserved[number]) =>
    comparable && after[key] !== null ? before[key] === after[key] : null;
  return {
    delta: { mcp: difference('mcp'), committedBytes: difference('committedBytes'),
      privateResidentBytes: difference('privateResidentBytes') },
    preserved: { history: unchanged('history'), review: unchanged('review'), otherWork: unchanged('otherWork') },
  };
}

function append(file: string, data: Fields) {
  const checksum: string = fingerprint(data);
  writeFileSync(file, JSON.stringify({ data, checksum }), { mode: 0o600, flag: 'wx', flush: true });
  requireCheck(isDeepStrictEqual(read(file, 16384), { data, checksum }), 'save-unverified');
  return checksum;
}

type Subject = { workId: string; attempt: string; parent: string; child: string; ledger: string };

function unchangedDisplay(directory: string, prepared: Fields) {
  try { return checkResume(directory, prepared) === prepared.display; }
  catch { return false; } // 再開中や読取不明でも操作の結果は失わない。
}

function record(directory: string, input: Fields, subject: Subject, prepared: string, result: string,
  context: Context, reservations: Reservation[]) {
  const saved = read(prepared, 16384);
  requireCheck(ledgerRecord(saved) && ledgerRecord(saved.data) && digest(input.receipt) &&
    saved.checksum === input.receipt && fingerprint(saved.data) === input.receipt &&
    isDeepStrictEqual(saved.data.subject, subject), 'receipt-required');
  const { receipt, operation } = input;
  fields(operation, ['child', 'outcome', 'proof'], 'operation-required');
  requireCheck(operation.child === subject.child && digest(operation.proof) &&
    ['archived', 'cancelled', 'failed', 'unknown'].some(v => v === operation.outcome), 'operation-required');
  const before = observation(saved.data.before, subject.child);
  const after = observation(input.after, subject.child);
  const { delta, preserved } = compare(before, after);
  const stable = saved.data.workDigest === fingerprint(context.work) &&
    saved.data.reservations === fingerprint(reservations) && unchangedDisplay(directory, saved.data);
  const verified = stable && operation.outcome === 'archived' && Object.values(preserved).every(v => v === true) &&
    Object.values(delta).every(v => v !== null);
  const report = { operation, after, delta, preserved, stable, verified };
  append(result, { subject, receipt, ...report });
  return { status: 'recorded', ...report };
}

const keys = ['workId', 'attempt', 'parent', 'child'];

function decide(root: string, directory: string, command: string, input: Fields,
  rows: Reservation[], context: Context) {
  const { workId, attempt, parent, child } = input;
  requireCheck(validId(workId) && validId(attempt) && thread(parent) && thread(child) && child !== parent,
    'identity-unverified');
  const subject = { workId, attempt, parent, child, ledger: context.ledger };
  const reservations = rows.filter(row => row.ledger === context.ledger);
  // 発行キーは仕事・試行・親のどれを替えても同じ。片方の欠落や書きかけを再発行で隠さない。
  const prefix = join(root, 'agent-archive-' + sha256(child));
  const prepared = prefix + '.prepared.json', result = prefix + '.result.json';
  requireCheck(!present(result), 'already-recorded');
  if (command === 'record') {
    fields(input, [...keys, 'receipt', 'operation', 'after'], 'invalid-input');
    return record(directory, input, subject, prepared, result, context, reservations);
  }
  requireCheck(!present(prepared), 'already-prepared');
  const planning = command === 'plan';
  requireCheck(planning || command === 'prepare', 'invalid-command');
  fields(input, [...keys, 'live', 'confirmation', 'evidence', ...(planning ? [] : ['approval', 'before'])],
    'invalid-input');
  requireCheck(reservations.every(row => !row.active &&
    row.scratch?.phase !== 'creating' && row.scratch?.phase !== 'deleting'), 'reservation-pending');
  const childInfo = checkChild(input, context);
  const completed = checkFinish(input, context);
  const display = checkResume(directory, completed);
  const candidate = { subject, ...childInfo, ...completed,
    reservations: fingerprint(reservations), display };
  const plan: string = fingerprint(candidate);
  if (planning) return { status: 'candidate', subject, plan };
  const { approval } = input;
  fields(approval, ['plan', 'proof'], 'approval-required');
  requireCheck(approval.plan === plan && digest(approval.proof), 'approval-required');
  const before = observation(input.before, child);
  requireCheck([...metrics, ...preserved].every(k => before[k] !== null), 'baseline-required');
  requireCheck(checkResume(directory, completed) === display, 'display-changed');
  const receipt = append(prepared, { ...candidate, approval, before });
  requireCheck(checkResume(directory, completed) === display, 'display-changed');
  return { status: 'prepared', subject, receipt };
}

// 共通予約簿、仕事台帳の順に排他する。通常の予約と再開には記録の有無を持ち込まない。
export function archiveCommand(root: string | null, directory: string, command: string, input: unknown) {
  try {
    requireCheck(root !== null, 'unsupported');
    requireCheck(ledgerRecord(input), 'invalid-input');
    const store = unlinkedPath(root, { kind: 'directory' });
    const dir = unlinkedPath(directory, { kind: 'directory' });
    return withReservations(store, (rows: Reservation[], save: () => string) =>
      withTrial(dir, input, save, (context: Context) => decide(store, dir, command, input, rows, context)));
  } catch (error) {
    const code = ledgerRecord(error) ? error.code : null;
    const reason = error instanceof Hold ? error.message : code === 'EEXIST' ? 'busy-or-existing' :
      code === 'PENDING_SAVE' ? 'pending-save' : 'unverified';
    return { status: 'hold', reason };
  }
}
