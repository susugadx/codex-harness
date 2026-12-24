import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { activeEdit, type EditRequest } from './edit-evidence.mjs';
import { reviewModeOf, type LedgerFields } from './work.mjs';
import { sha256, sortedJsonHash, unlinkedPath, worktreeIdentity } from './target.mjs';
import { digest, latestTrials, ledgerRecord, list, namedTrials, taskKey, validId, validStart, validTrialState,
  type SavedTrial, type TrialState } from './work-trials.mjs';

interface AuthorityFields {
  lead?: unknown; order?: unknown; instruction?: unknown; scope?: unknown; limits?: unknown;
}
export interface RequestFields extends AuthorityFields {
  workId?: unknown; start?: unknown; attempt?: unknown; agent?: unknown; actor?: unknown;
  next?: unknown; stallMs?: unknown; explicit?: unknown; token?: unknown; proof?: unknown;
  hold?: unknown; design?: unknown; assessment?: unknown; claim?: unknown; idle?: unknown;
  outcome?: unknown; previous?: unknown; released?: unknown; accepted?: unknown; lift?: unknown;
  newAttempt?: unknown; newAgent?: unknown; authorized?: unknown; decision?: unknown;
}

// 保存内容の照合だけでは各項目の型や有無は確定しない。更新時も未使用の欄はそのまま残す。
interface RecordFields extends AuthorityFields {
  binding?: unknown; source?: unknown; attempt?: unknown; agent?: unknown; revision?: unknown;
  updated?: unknown; next?: unknown; stallMs?: unknown; proof?: unknown; blocks?: unknown;
  claim?: unknown; progress?: unknown; decision?: unknown; assessment?: unknown;
}
interface SelectedTrial extends SavedTrial {
  id: string; agent: string; role: EditRequest['role']; state: TrialState; started: number;
}
interface Context {
  root: string; tree: string; work: LedgerFields; trial: SelectedTrial; record: RecordFields;
  token: string; holdToken: string; dashboard: Display['hold'];
}
interface Display {
  hold: 'user' | 'design' | 'approval' | 'unknown' | null;
  version: string | null;
}

function requireValue(ok: unknown): asserts ok {
  if (!ok) throw new Error('unverified continuation');
}

// 直接呼び出しでも、個々の入力欄の有無と値は操作ごとに確認する。
const requestFields = (value: unknown): value is RequestFields =>
  value !== null && (typeof value === 'object' || typeof value === 'function');
const integer = (value: unknown): value is number => Number.isSafeInteger(value);
const hash = (value: unknown) => sha256(JSON.stringify(value));
const holds = ['interrupted', 'design', 'approval', 'user', 'revoked'] as const;
const releases = { approve: 'approval', resume: 'user', reauthorize: 'revoked' } as const;
type Hold = typeof holds[number];
type Blocks = Partial<Record<Hold | 'null', unknown>>;
const release = (key: string): key is keyof typeof releases => Object.hasOwn(releases, key);

// 保存時に保留の内容までは検証していないので、参照する欄だけを絞る。
function blocksOf(record: RecordFields): Blocks {
  requireValue(record.blocks != null);
  if (typeof record.blocks === 'object') return record.blocks;
  return { ...record.blocks };
}

// 優先順位は表示にだけ使い、同じ種類の別件も一つずつ照合する。
function addBlock(blocks: Blocks, hold: unknown, proof: string) {
  const kind = holds.find(key => key === hold);
  requireValue(kind);
  const refs = blocks[kind] ?? [];
  requireValue(list(refs) || typeof refs === 'string');
  if (refs.includes(proof)) return blocks;
  const next = { ...blocks, [kind]: [...refs, proof] };
  requireValue(Buffer.byteLength(JSON.stringify(next)) <= 4096);
  return next;
}

function liftBlocks(blocks: Blocks, lift: unknown) {
  requireValue(ledgerRecord(lift) && Object.keys(lift).length);
  const next = { ...blocks };
  for (const [action, refs] of Object.entries(lift)) {
    requireValue(release(action) && list(refs) && refs.length);
    const kind = releases[action];
    const prior = blocks[kind];
    requireValue(list(prior) || typeof prior === 'string');
    const remaining = new Set<unknown>(prior);
    for (const ref of refs) requireValue(validId(ref) && remaining.delete(ref));
    if (remaining.size) next[kind] = [...remaining];
    else delete next[kind];
  }
  return next;
}

function readFile(path: string, limit: number): unknown {
  const before = lstatSync(path, { bigint: true });
  const same = (stat: BigIntStats) => stat.isFile() && stat.nlink === 1n && stat.ino === before.ino && stat.dev === before.dev &&
    stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
  requireValue(same(before) && before.ino !== 0n && before.size <= BigInt(limit));
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    requireValue(same(fstatSync(fd, { bigint: true })));
    const data = Buffer.alloc(Number(before.size));
    let used = 0;
    while (used < data.length) {
      const count = readSync(fd, data, used, data.length - used, null);
      requireValue(count > 0);
      used += count;
    }
    requireValue(same(fstatSync(fd, { bigint: true })) && same(lstatSync(path, { bigint: true })));
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } finally { closeSync(fd); }
}

function readSaved(path: string) {
  const saved = readFile(path, 8192);
  requireValue(ledgerRecord(saved) && ledgerRecord(saved.record));
  const record: RecordFields = saved.record;
  return { record, checksum: saved.checksum };
}

function authority(input: AuthorityFields) {
  const { lead, order, instruction, scope, limits } = input;
  requireValue(validId(lead) && validId(instruction) && validId(scope) && validId(limits) && integer(order) && order > 0);
  return { lead, order, instruction, scope, limits };
}

function selected(work: LedgerFields, tree: string, id: unknown, agent: unknown) {
  requireValue(list(work.attempts) && integer(work.start) && validId(id) && validId(agent));
  const matches = work.attempts.filter(row => {
    requireValue(row != null);
    return ledgerRecord(row) && row.id === id;
  });
  const a = matches[0];
  requireValue(matches.length === 1 && ledgerRecord(a));
  checkTrial(a, tree, id, agent, work.start);
  return a;
}

// 選択した行そのものを保持し、後続の探索も同じ配列の位置から始める。
function checkTrial(a: { [K in keyof SavedTrial]?: unknown }, tree: string, id: string, agent: string, start: number): asserts a is SelectedTrial {
  requireValue(a.id === id && a.agent === agent && a.editTree === tree &&
    (a.role === 'parent' || a.role === 'worker') && validId(a.task) &&
    validTrialState(a.state) && integer(a.started) && a.started >= start &&
    (a.state === 'running' ? !Object.hasOwn(a, 'ended') : integer(a.ended) && a.ended >= a.started));
}

// 状態と回収結果が変わっても同じ試行を参照する。
function trialSource({ state, ended, changes, ...source }: SelectedTrial) {
  return source;
}

function matchesSource(saved: unknown, trial: SelectedTrial) {
  const source = trialSource(trial);
  // 旧記録は現在のキー順でも照合する。保存時の順序を推測しない。
  return saved === sortedJsonHash(source) || saved === hash(source);
}

function bind(record: RecordFields, trial: SelectedTrial): RecordFields {
  return { ...record, attempt: trial.id, agent: trial.agent, source: sortedJsonHash(trialSource(trial)), progress: null,
    updated: Math.max(Number(record.updated), trial.started) };
}

function checkWriter(root: string, work: LedgerFields, trial: SelectedTrial) {
  const { id, agent, role, checkout, writes } = trial;
  requireValue(validId(work.workId) && validId(checkout) && list(writes) && writes.every(name => typeof name === 'string'));
  activeEdit(work, { workId: work.workId, root, id, agent, role, checkout, paths: writes }, Date.now());
}

// 同名でも役が違えば別の仕事。台帳上で worker の枠を引き取った親だけを追う。
function successor(attempts: SavedTrial[], trial: SelectedTrial, target: SelectedTrial) {
  if (trial.task !== target.task) return false;
  let current: SavedTrial = trial;
  for (let i = attempts.indexOf(trial) + 1; i < attempts.length; i++) {
    const next = attempts[i];
    if (next.task !== trial.task) continue;
    if (next.role === current.role) current = next;
    else if (current.role === 'worker' && next.takeover === current.id &&
      !latestTrials([current, next]).has(taskKey('worker', trial.task))) current = next;
    if (next === target) return current === target;
  }
  return false;
}

function change(command: string, input: RequestFields, context: Context): RecordFields {
  const { root, tree, work, trial, record, token, dashboard } = context;
  const { actor, proof, next } = input;
  requireValue(input.token === token || (command === 'hold' && input.token === context.holdToken));
  requireValue(validId(proof) && validId(next));
  requireValue(command === 'instruct' ? actor === input.lead && input.previous === record.lead : actor === record.lead);
  const now = Date.now();
  const currentBlocks = blocksOf(record);
  // JSON の文字列・配列・オブジェクトに 1 を足しても安全整数にはならない。
  const { revision } = record;
  requireValue(typeof revision === 'number' || typeof revision === 'boolean' || revision === null);
  const updated = { ...record, revision: Number(revision) + 1, proof, next, updated: Math.max(now, Number(record.updated)) };
  requireValue(Number.isSafeInteger(updated.revision));
  if (command === 'hold') return { ...updated, blocks: addBlock(currentBlocks, input.hold, proof) };
  if (command === 'assess') {
    const { design, ...blocks } = currentBlocks;
    const refs = input.design;
    requireValue(input.order === record.order && validId(input.assessment) && list(design) &&
      list(refs) && refs.length === design.length && design.every(ref => refs.includes(ref)));
    return { ...updated, blocks, assessment: input.assessment };
  }
  if (command === 'resolve') {
    // 受信の有無だけでは書き込み終了を証明できない。
    const id = ledgerRecord(record.claim) ? record.claim.id : undefined;
    requireValue(record.claim && input.claim === id && input.idle === true &&
      (input.outcome === 'not-sent' || input.outcome === 'finished'));
    return { ...updated, claim: null };
  }
  if (command === 'progress') {
    requireValue(!Object.keys(currentBlocks).length && trial.state === 'running' && now >= Number(record.updated) &&
      proof !== record.proof && (!ledgerRecord(record.progress) || proof !== record.progress.proof));
    return { ...updated, progress: { at: now, proof } };
  }
  if (command === 'instruct') {
    const fresh = authority(input);
    requireValue(fresh.order > Number(record.order) && fresh.instruction !== record.instruction &&
      input.explicit === true && input.released === true && input.accepted === fresh.lead);
    // 統括の交代だけでは本人の停止も、未回収の送信も消えない。
    if (input.lift === undefined) return { ...updated, ...fresh };
    return { ...updated, ...fresh, blocks: liftBlocks(currentBlocks, input.lift) };
  }
  requireValue(!record.claim && !Object.values(releases).some(key => currentBlocks[key]) && !dashboard);
  if (command === 'follow') {
    requireValue(trial.state !== 'running' && input.idle === true);
    const target = selected(work, tree, input.newAttempt, input.newAgent);
    namedTrials(work.attempts);
    requireValue(successor(work.attempts, trial, target));
    checkWriter(root, work, target);
    return bind(updated, target);
  }
  // 判断番号は未送達を含めて仕事全体で消費し、回収や担当の変更でも戻さない。
  const nextDecision = Number(record.decision ?? 0) + 1;
  requireValue(command === 'claim' && input.idle === true && input.authorized === true &&
    input.order === record.order && Number.isSafeInteger(nextDecision) && input.decision === String(nextDecision) &&
    (work.deadline === null || Date.now() < Number(work.deadline)));
  // 判断の根拠と相談要否は仕事記録に残し、ここでは参照先だけを扱う。
  if (currentBlocks.design || input.assessment !== undefined) requireValue(validId(input.assessment));
  checkWriter(root, work, trial);
  return { ...updated, blocks: {}, decision: input.decision, assessment: input.assessment ?? record.assessment ?? null,
    claim: { id: token, attempt: trial.id, agent: trial.agent } };
}

function readDisplay(display: string): Display {
  try {
    if (!lstatSync(display, { throwIfNoEntry: false })) return { hold: null, version: null };
    const current = readFile(display, 2 * 1024 ** 2);
    requireValue(ledgerRecord(current) && integer(current.reviewRound) && current.reviewRound > 0 &&
      digest(current.targetId) && (current.head === null ||
        (typeof current.head === 'string' && /^[a-f0-9]{40}$/.test(current.head))) &&
      (current.hold == null || current.hold === 'user' || current.hold === 'design' || current.hold === 'approval'));
    return { hold: current.hold ?? null, version: hash(current) };
  } catch { return { hold: 'unknown', version: 'unknown' }; }
}

function save(record: RecordFields, pending: string, path: string) {
  const output = JSON.stringify({ record, checksum: hash(record) });
  requireValue(Buffer.byteLength(output) <= 8192);
  writeFileSync(pending, output, { flag: 'wx', flush: true, mode: 0o600 });
  renameSync(pending, path);
}

function view(record: RecordFields, trial: SelectedTrial, display: Display, work: LedgerFields, claimed: boolean) {
  const now = Date.now();
  const progress: { at?: unknown } | null = typeof record.progress === 'object' ? record.progress : null;
  const age = now - Number(progress?.at ?? trial.started);
  const holdToken = hash([record, work]);
  const token = hash([holdToken, display.version]);
  const blocks = blocksOf(record);
  const hold = holds.findLast(key => blocks[key]) ?? null;
  const refs = blocks[hold ?? 'null'];
  const holdRef = ledgerRecord(refs) ? refs[0] : list(refs) || typeof refs === 'string' ? refs[0] : undefined;
  return { claimed, token, holdToken, record: { ...record, hold, holdRef },
    task: trial.task, role: trial.role, state: trial.state, dashboard: display.hold,
    stalled: trial.state === 'running' && (now < Number(record.updated) || age >= Number(record.stallMs)) };
}

// 一仕事の親だけが選択した試行を追う。通知を読んだだけでは判断も再開も進めない。
export function resume(command: string, directory: string, root: string, input: unknown) {
  const dir = unlinkedPath(directory, { kind: 'directory' });
  const tree = worktreeIdentity(root).id;
  const lock = join(dir, 'parent.lock');
  const fd = openSync(lock, 'wx', 0o600);
  try {
    const path = join(dir, 'continuation.json'), pending = join(dir, 'continuation.pending');
    const display = join(dir, 'dashboard-current.json');
    requireValue(!lstatSync(pending, { throwIfNoEntry: false }));
    const work = readFile(join(dir, 'work.json'), 8 * 1024 ** 2);
    requireValue(ledgerRecord(work));
    requireValue(requestFields(input));
    const mode = reviewModeOf(work);
    requireValue(mode && validId(input.workId) && input.workId === work.workId &&
      input.start === work.start && validStart(mode, work.start));
    const saved = command === 'init' ? undefined : readSaved(path);
    const lookup = command === 'show' && !Object.hasOwn(input, 'attempt') && !Object.hasOwn(input, 'agent');
    const key = lookup ? saved?.record : input;
    requireValue(key);
    let trial = selected(work, tree, key.attempt, key.agent);
    const location = lstatSync(dir, { bigint: true });
    const binding = hash([String(location.dev), String(location.ino), String(location.birthtimeNs),
      tree, work.workId, work.start, mode, work.editBase, work.editRef]);
    const dashboard = readDisplay(display);
    const marker = join(dir, 'continuation.started');
    let record: RecordFields;
    if (command === 'init') {
      requireValue(!lstatSync(path, { throwIfNoEntry: false }) && input.explicit === true &&
        input.actor === input.lead && validId(input.next) &&
        integer(input.stallMs) && input.stallMs > 0);
      record = bind({ binding, ...authority(input), revision: 1, updated: Date.now(),
        next: input.next, stallMs: input.stallMs, blocks: {}, claim: null }, trial);
      // 開始印だけ残った中断も初期化済みとして扱う。
      writeFileSync(marker, JSON.stringify(binding), { flag: 'wx', flush: true, mode: 0o600 });
    } else {
      requireValue(saved && readFile(marker, 128) === binding);
      record = saved.record;
      requireValue(saved.checksum === hash(record) && record.binding === binding &&
        matchesSource(record.source, trial) && record.attempt === trial.id && record.agent === trial.agent);
      const current = view(record, trial, dashboard, work, false);
      if (command === 'show') return current;
      record = change(command, input, { root, tree, work, trial, record, token: current.token,
        holdToken: current.holdToken, dashboard: dashboard.hold });
      trial = selected(work, tree, record.attempt, record.agent);
    }
    // 手動の表示更新は親の排他外。確保と追跡先変更だけが表示の確認を必要とする。
    const guarded = command === 'claim' || command === 'follow';
    const unchanged = () => readDisplay(display).version === dashboard.version &&
      (work.deadline === null || Date.now() < Number(work.deadline));
    if (guarded) requireValue(unchanged());
    save(record, pending, path);
    if (guarded && !unchanged()) {
      // 送達不明の確保は残す。追跡先は排他中に旧割当を維持し、古い入力は失効させる。
      if (command === 'follow' && saved) save({ ...saved.record, revision: record.revision }, pending, path);
      throw new Error('unverified continuation');
    }
    return view(record, trial, dashboard, work, command === 'claim');
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}
