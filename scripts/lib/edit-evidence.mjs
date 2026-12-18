import { isDeepStrictEqual } from 'node:util';
import { editSnapshot, readGit, relativeName, sha256, targetIdentity, worktreeIdentity } from './target.mjs';
import { currentDependencies, digest, latestTrials, taskKey, validId, writers } from './work-trials.mjs';

function requireEdit(ok) {
  if (!ok) throw new Error('unverified edit ownership');
}

function covers(paths, name) {
  const key = relativeName(name);
  return paths.some(p => key === p || key.startsWith(p + '/'));
}

// 各試行で変わったパスだけを、その時の予約に照合する。前回からの取り消しも変更。
function changedPaths(previous, changes, writes) {
  requireEdit(Array.isArray(changes));
  const before = new Map(previous);
  const after = new Map(changes);
  requireEdit(after.size === changes.length);
  for (const [, hash] of changes) requireEdit(hash === null || digest(hash));
  const changed = new Set([...before.keys(), ...after.keys()]);
  for (const name of changed) {
    if (before.get(name) === after.get(name)) changed.delete(name);
    else requireEdit(covers(writes, name));
  }
  return changed;
}

const empty = { cumulative: [], staged: [] };

function checkDelta(previous, changes, a) {
  const paths = changedPaths(previous.cumulative, changes.cumulative, a.writes);
  const staged = a.startsClean ? [] : previous.staged;
  for (const name of changedPaths(staged, changes.staged, a.writes)) paths.add(name);
  return paths;
}

function lastChanges(work, tree) {
  return work.attempts.findLast(a => a.editTree === tree && a.state !== 'running')?.changes ?? empty;
}

// 固定対象で失効した入力だけを追う。部分修正や停止で再確認済みにしない。
function checkInputs(attempts, targetId, changes) {
  const latest = latestTrials(attempts);
  const ready = currentDependencies(attempts, latest, targetId);
  for (const a of latest.values()) if (a.editTree) requireEdit(ready.has(a.id));
  const tasks = new Map(attempts.map(a => [a.id, taskKey(a.role, a.task)]));
  const stale = new Set();
  for (const [a, paths] of changes) {
    // 再確認自体が別の入力の更新で失効していたら、その結論は使わない。
    const current = a.dependsOn.every(id => ready.has(id));
    const confirmed = current && a.state === 'completed' && digest(a.changes.recheck);
    const owner = tasks.get(a.id);
    const from = tasks.get(a.takeover);
    const inputs = new Set(a.dependsOn.map(id => tasks.get(id)));
    // 引取で入力と利用側が同じ役・task になった場合は、最新の完了試行自身が現行入力。
    if (ready.has(a.id)) inputs.add(owner);
    for (const item of stale) {
      // 引取で仕事の担当が移る。どの変更を再確認したかは回収ごとに照合する。
      if (item.owner === from) item.owner = owner;
      if (item.inputs.delete(from)) item.inputs.add(owner);
      if (!confirmed || item.owner !== owner || item.tree !== a.editTree || !item.inputs.isSubsetOf(inputs)) continue;
      for (const name of item.paths) if (covers(a.writes, name)) item.paths.delete(name);
      if (!item.paths.size) stale.delete(item);
    }
    // 元の一試行の入力は一組。別々の回収で入力を一つずつ確認済みにしない。
    if (!current && paths.size) stale.add({ tree: a.editTree, owner, inputs, paths: new Set(paths) });
  }
  requireEdit(!stale.size);
}

// 予約と検査で同じ順に引取をたどる。停止中の変更は次の担当が完了するまで残る。
export function editHistory(attempts, changes) {
  const previous = new Map();
  const pending = new Map();
  const edits = [];
  for (const a of attempts) {
    const key = taskKey(a.role, a.task);
    const paths = new Set();
    function inherit(from) {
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
    if (!a.writes.length) {
      requireEdit(!Object.hasOwn(a, 'editTree') && !Object.hasOwn(a, 'startsClean') &&
        !Object.hasOwn(a, 'changes') && !Object.hasOwn(a, 'takeover'));
      continue;
    }
    requireEdit(writers.includes(a.role) && digest(a.editTree) && typeof a.startsClean === 'boolean');
    edits.push(a);
    if (a.state === 'running') continue;
    requireEdit(a.changes && ['completed', 'failed', 'stopped'].includes(a.state));
    const changed = checkDelta(previous.get(a.editTree) ?? empty, a.changes, a);
    previous.set(a.editTree, a.changes);
    changes?.set(a, changed);
    if (a.state !== 'completed') {
      for (const name of changed) paths.add(name);
      if (paths.size) pending.set(key, { tree: a.editTree, paths });
    }
  }
  return { edits, previous, pending };
}

// 回収後の正規 commit では累積差分を保ったままステージだけが空になる。
function checkpoint(work, tree) {
  const prior = lastChanges(work, tree.id);
  const current = editSnapshot(tree.root, work.editBase);
  requireEdit(isDeepStrictEqual(current.cumulative, prior.cumulative) &&
    (!current.staged.length || isDeepStrictEqual(current.staged, prior.staged)));
  return current;
}

// 予約時点で未回収の変更が混ざっていれば、後から同じパスを予約しても救済しない。
export function bindEdit(work, attempt, root) {
  const tree = worktreeIdentity(root);
  for (const a of work.attempts) {
    if (!a.editTree) continue;
    requireEdit((a.checkout === attempt.checkout) === (a.editTree === tree.id));
  }
  attempt.startsClean = !checkpoint(work, tree).staged.length;
  attempt.editTree = tree.id;
}

export function activeEdit(work, { workId, id, agent, role, checkout, root, paths }, now) {
  requireEdit(work && work.workId === workId && validId(id) && validId(agent) && validId(checkout));
  const a = work.attempts.find(row => row.id === id);
  requireEdit(a?.state === 'running' && a.agent === agent && a.role === role && writers.includes(role) &&
    a.checkout === checkout.toLowerCase() && a.editTree === worktreeIdentity(root).id &&
    Number.isSafeInteger(now) && now >= a.started && (work.deadline === null || now < work.deadline));
  const latest = latestTrials(work.attempts);
  const ready = currentDependencies(work.attempts, latest);
  requireEdit(latest.get(taskKey(a.role, a.task)) === a && a.dependsOn.every(dep => ready.has(dep)));
  requireEdit(Array.isArray(paths) && paths.length);
  for (const name of paths) requireEdit(covers(a.writes, name));
  return a;
}

export function collectChanges(work, a, root) {
  const tree = worktreeIdentity(root);
  requireEdit(tree.id === a.editTree);
  const changes = editSnapshot(tree.root, work.editBase);
  checkDelta(lastChanges(work, tree.id), changes, a);
  return changes;
}

// finish と保存済み結果の再照合ではファイルを開かず、固定時の台帳と対象の対応を確認する。
function proof(work, tree, targetId, base) {
  requireEdit(digest(tree) && digest(targetId) && typeof base === 'string' && /^[a-f0-9]{40}$/.test(base));
  const changes = new Map();
  const { edits, previous, pending } = editHistory(work.attempts, changes);
  requireEdit(!pending.size && edits.every(a => a.state !== 'running'));
  requireEdit(previous.has(tree) || edits.every(a => changes.get(a).size === 0));
  checkInputs(work.attempts, targetId, changes);
  const history = sha256(JSON.stringify([work.workId, work.start, work.editBase, work.editRef, edits, tree, targetId, base]));
  return { tree, targetId, base, history };
}

export function verifyEditTarget(work, root, scope, base = work.editBase) {
  const tree = worktreeIdentity(root);
  const { cumulative, staged } = checkpoint(work, tree);
  // 基準を更新できるのは開始時に追跡先を固定したときだけ。取得元は親が確認する。
  const upstream = work.editRef
    ? readGit(tree.root, ['show-ref', '--verify', '--hash', work.editRef], { localOnly: true }).trim()
    : work.editBase;
  requireEdit(base === upstream);
  // 作業の先行 commit と、上流で入った変更を元に戻す修正の両方を含める。
  const updated = base === work.editBase ? [] : editSnapshot(tree.root, base).cumulative;
  // 累積の削除だけが null。未コミットの削除は基準と相殺されても staged にハッシュが残る。
  for (const [name, hash] of [...cumulative, ...updated, ...staged]) {
    requireEdit(hash === null || scope.some(p => name === p || name.startsWith(p + '/')));
  }
  const { targetId } = targetIdentity(tree.root, scope);
  return proof(work, tree.id, targetId, base);
}

export function matchesEdits({ work, targetId, edits }) {
  try { return isDeepStrictEqual(edits, proof(work, edits.tree, targetId, edits.base)); }
  catch { return false; }
}
