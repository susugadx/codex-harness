import { isDeepStrictEqual } from 'node:util';
import { editSnapshot, readGit, relativeName, sha256, targetIdentity, worktreeIdentity } from './target.mjs';
import { currentDependencies, digest, latestTrials, hasWrites, list, namedTrials, taskKey, validId, writers } from './work-trials.mjs';

import type { SavedTrial } from './work-trials.mjs';
import type { LedgerFields } from './work.mjs';

type Snapshot = ReturnType<typeof editSnapshot>;
interface ChangeFields { cumulative?: unknown; staged?: unknown; recheck?: unknown }
type Changes = Snapshot & { recheck?: string };
type ChangedPaths = Map<SavedTrial, Set<string>>;
interface Pending { tree: string; paths: Set<string> }
interface Stale { tree: unknown; paths: Set<string>; owner: string | undefined; inputs: Set<string | undefined> }
export interface EditRequest {
  workId: string; id: string; agent: string; role: typeof writers[number];
  checkout: string; root: string; paths: readonly string[];
}

function requireEdit(ok: unknown): asserts ok {
  if (!ok) throw new Error('unverified edit ownership');
}

function covers(paths: unknown, name: unknown) {
  const key = relativeName(name);
  requireEdit(list(paths));
  return paths.some(p => key === p || key.startsWith(p + '/'));
}

// 各試行で変わったパスだけを、その時の予約に照合する。前回からの取り消しも変更。
function changeMap(value: unknown) {
  requireEdit(list(value));
  const result = new Map<string, string | null>();
  for (const row of value) {
    requireEdit(list(row));
    const [name, hash] = row;
    requireEdit(typeof name === 'string' && (hash === null || digest(hash)));
    result.set(name, hash);
  }
  requireEdit(result.size === value.length);
  return result;
}

function changedPaths(previous: unknown, changes: unknown, writes: unknown) {
  const before = changeMap(previous);
  const after = changeMap(changes);
  const changed = new Set([...before.keys(), ...after.keys()]);
  for (const name of changed) {
    if (before.get(name) === after.get(name)) changed.delete(name);
    else requireEdit(covers(writes, name));
  }
  return changed;
}

const empty: Snapshot = { cumulative: [], staged: [] };

function changeFields(value: unknown): ChangeFields {
  requireEdit(value !== null && typeof value === 'object');
  return value;
}

function checkDelta(previous: ChangeFields, changes: ChangeFields, a: SavedTrial) {
  const paths = changedPaths(previous.cumulative, changes.cumulative, a.writes);
  const staged = a.startsClean ? [] : previous.staged;
  for (const name of changedPaths(staged, changes.staged, a.writes)) paths.add(name);
  return paths;
}

function lastChanges(work: LedgerFields, tree: string) {
  namedTrials(work.attempts);
  return changeFields(work.attempts.findLast(a => a.editTree === tree && a.state !== 'running')?.changes ?? empty);
}

// 固定対象で失効した入力だけを追う。部分修正や停止で再確認済みにしない。
function checkInputs(attempts: SavedTrial[], targetId: string, changes: ChangedPaths) {
  const latest = latestTrials(attempts);
  const ready = currentDependencies(attempts, latest, targetId);
  for (const a of latest.values()) if (a.editTree) requireEdit(ready.has(a.id));
  const tasks = new Map(attempts.map(a => [a.id, taskKey(a.role, a.task)]));
  const stale = new Set<Stale>();
  for (const [a, paths] of changes) {
    // 再確認自体が別の入力の更新で失効していたら、その結論は使わない。
    requireEdit(list(a.dependsOn));
    const dependencies = a.dependsOn;
    const current = dependencies.every(id => ready.has(id));
    const confirmed = current && a.state === 'completed' && digest(changeFields(a.changes).recheck);
    const owner = tasks.get(a.id);
    const from = tasks.get(a.takeover);
    const inputs = new Set(dependencies.map(id => tasks.get(id)));
    // 引取で入力と利用側が同じ役・task になった場合は、最新の完了試行自身が現行入力。
    if (ready.has(a.id)) inputs.add(owner);
    for (const item of stale) {
      // 引取で仕事の担当が移る。どの変更を再確認したかは回収ごとに照合する。
      if (item.owner === from) item.owner = owner;
      if (item.inputs.delete(from)) item.inputs.add(owner);
      if (!confirmed || item.owner !== owner || item.tree !== a.editTree || ![...item.inputs].every(id => inputs.has(id))) continue;
      for (const name of item.paths) if (covers(a.writes, name)) item.paths.delete(name);
      if (!item.paths.size) stale.delete(item);
    }
    // 元の一試行の入力は一組。別々の回収で入力を一つずつ確認済みにしない。
    if (!current && paths.size) stale.add({ tree: a.editTree, owner, inputs, paths: new Set(paths) });
  }
  requireEdit(!stale.size);
}

// 予約と検査で同じ順に引取をたどる。停止中の変更は次の担当が完了するまで残る。
export function editHistory(attempts: SavedTrial[], changes?: ChangedPaths) {
  const previous = new Map<string, ChangeFields>();
  const pending = new Map<string, Pending>();
  const edits: SavedTrial[] = [];
  for (const a of attempts) {
    const key = taskKey(a.role, a.task);
    const paths = new Set<string>();
    function inherit(from: string) {
      const prior = pending.get(from);
      if (!prior) return;
      requireEdit(a.editTree === prior.tree);
      for (const name of prior.paths) {
        requireEdit(covers(a.writes, name));
        paths.add(name);
      }
      pending.delete(from);
    }
    inherit(key);
    if (a.takeover) inherit(taskKey('worker', a.task));
    if (!hasWrites(a.writes)) {
      requireEdit(!Object.hasOwn(a, 'editTree') && !Object.hasOwn(a, 'startsClean') &&
        !Object.hasOwn(a, 'changes') && !Object.hasOwn(a, 'takeover'));
      continue;
    }
    requireEdit(writers.some(role => role === a.role) && digest(a.editTree) && typeof a.startsClean === 'boolean');
    edits.push(a);
    if (a.state === 'running') continue;
    requireEdit(a.changes && ['completed', 'failed', 'stopped'].some(state => state === a.state));
    const fields = changeFields(a.changes);
    const changed = checkDelta(previous.get(a.editTree) ?? empty, fields, a);
    previous.set(a.editTree, fields);
    changes?.set(a, changed);
    if (a.state !== 'completed') {
      for (const name of changed) paths.add(name);
      if (paths.size) pending.set(key, { tree: a.editTree, paths });
    }
  }
  return { edits, previous, pending };
}

// 回収後の正規 commit では累積差分を保ったままステージだけが空になる。
function checkpoint(work: LedgerFields, tree: ReturnType<typeof worktreeIdentity>) {
  const prior = lastChanges(work, tree.id);
  if (typeof work.editBase !== 'string') throw new Error('invalid edit base');
  const current = editSnapshot(tree.root, work.editBase);
  requireEdit(isDeepStrictEqual(current.cumulative, prior.cumulative) &&
    (!current.staged.length || isDeepStrictEqual(current.staged, prior.staged)));
  return current;
}

// 予約時点で未回収の変更が混ざっていれば、後から同じパスを予約しても救済しない。
export function bindEdit(work: LedgerFields, attempt: SavedTrial, root: string) {
  const tree = worktreeIdentity(root);
  namedTrials(work.attempts);
  for (const a of work.attempts) {
    if (!a.editTree) continue;
    requireEdit((a.checkout === attempt.checkout) === (a.editTree === tree.id));
  }
  attempt.startsClean = !checkpoint(work, tree).staged.length;
  attempt.editTree = tree.id;
}

export function activeEdit(work: LedgerFields | null, { workId, id, agent, role, checkout, root, paths }: EditRequest, now: number) {
  requireEdit(work && work.workId === workId && validId(id) && validId(agent) && validId(checkout));
  namedTrials(work.attempts);
  const a = work.attempts.find(row => row.id === id);
  requireEdit(a?.state === 'running' && a.agent === agent && a.role === role && writers.includes(role) &&
    a.checkout === checkout.toLowerCase() && a.editTree === worktreeIdentity(root).id &&
    Number.isSafeInteger(now) && now >= Number(a.started) && (work.deadline === null || now < Number(work.deadline)));
  const latest = latestTrials(work.attempts);
  const ready = currentDependencies(work.attempts, latest);
  requireEdit(latest.get(taskKey(a.role, a.task)) === a && list(a.dependsOn) && a.dependsOn.every(dep => ready.has(dep)));
  requireEdit(list(paths) && paths.length);
  for (const name of paths) requireEdit(covers(a.writes, name));
  return a;
}

export function collectChanges(work: LedgerFields, a: SavedTrial, root: string): Changes {
  const tree = worktreeIdentity(root);
  requireEdit(tree.id === a.editTree);
  if (typeof work.editBase !== 'string') throw new Error('invalid edit base');
  const changes = editSnapshot(tree.root, work.editBase);
  checkDelta(lastChanges(work, tree.id), changes, a);
  return changes;
}

// finish と保存済み結果の再照合ではファイルを開かず、固定時の台帳と対象の対応を確認する。
function proof(work: LedgerFields, tree: unknown, targetId: unknown, base: unknown) {
  requireEdit(digest(tree) && digest(targetId) && typeof base === 'string' && /^[a-f0-9]{40}$/.test(base));
  const changes: ChangedPaths = new Map();
  namedTrials(work.attempts);
  const { edits, previous, pending } = editHistory(work.attempts, changes);
  requireEdit(!pending.size && edits.every(a => a.state !== 'running'));
  requireEdit(previous.has(tree) || edits.every(a => changes.get(a)?.size === 0));
  checkInputs(work.attempts, targetId, changes);
  const history = sha256(JSON.stringify([work.workId, work.start, work.editBase, work.editRef, edits, tree, targetId, base]));
  return { tree, targetId, base, history };
}

export function verifyEditTarget(work: LedgerFields, root: string, scope: readonly string[], base = work.editBase) {
  const tree = worktreeIdentity(root);
  const { cumulative, staged } = checkpoint(work, tree);
  // 基準を更新できるのは開始時に追跡先を固定したときだけ。取得元は親が確認する。
  let upstream = work.editBase;
  if (work.editRef) {
    requireEdit(typeof work.editRef === 'string');
    upstream = readGit(tree.root, ['show-ref', '--verify', '--hash', work.editRef], { localOnly: true }).trim();
  }
  requireEdit(typeof base === 'string' && base === upstream);
  // 作業の先行 commit と、上流で入った変更を元に戻す修正の両方を含める。
  const updated = base === work.editBase ? [] : editSnapshot(tree.root, base).cumulative;
  // 累積の削除だけが null。未コミットの削除は基準と相殺されても staged にハッシュが残る。
  for (const [name, hash] of [...cumulative, ...updated, ...staged]) {
    requireEdit(hash === null || scope.some(p => name === p || name.startsWith(p + '/')));
  }
  const { targetId } = targetIdentity(tree.root, scope);
  return proof(work, tree.id, targetId, base);
}

export function matchesEdits({ work, targetId, edits }: { work: LedgerFields; targetId?: unknown; edits?: unknown }) {
  try {
    requireEdit(edits !== null && typeof edits === 'object');
    const fields: { tree?: unknown; base?: unknown } = edits;
    return isDeepStrictEqual(edits, proof(work, fields.tree, targetId, fields.base));
  }
  catch { return false; }
}
