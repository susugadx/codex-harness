import { closeSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { localPath, relativeName, unlinkedPath, worktreeIdentity } from './target.mjs';
import { checks, writers, contributors, contributorsOnly, currentDependencies, digest, latestTrials,
  ledgerRecord, taskKey, validId, validStart } from './work-trials.mjs';
import { assessEvidence } from './review-checks.mjs';

export { validId };
const collides = (a,b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

// 旧台帳の保存形式や試行の追記を変えず、保存を介さない利用でも同じ仕事の方式を照合する。
const initialModes = new WeakMap();
const unmarked = Symbol('unmarked');
const storedMode = work => Object.hasOwn(work, 'reviewMode') ? work.reviewMode : unmarked;
function bindMode(work) {
  initialModes.set(work, storedMode(work));
  return work;
}

// 元の方式で原文を解釈し、現在の値との一致は予約・完了の条件として別に判定する。
function reviewContext(work) {
  const current = storedMode(work);
  const original = initialModes.has(work) ? initialModes.get(work) : current;
  const recorded = original !== unmarked;
  const mode = recorded ? original : 'four-source';
  const known = mode === 'two-source' || mode === 'four-source';
  return { mode: known ? mode : null, recorded, valid: known && current === original };
}

export function reviewModeOf(work) {
  const { mode, valid } = reviewContext(work);
  return valid ? mode : null;
}

// 適用する方式が同じでも、記録のない旧台帳を明示の4経路に書き換えない。
export function sameReviewMode(left, right) {
  return ledgerRecord(left) && ledgerRecord(right) &&
    reviewModeOf(left) !== null && reviewModeOf(right) !== null && storedMode(left) === storedMode(right);
}

// 呼び出し側が一覧を変更しても台帳の予約・検査条件には影響させない。
export function ledgerRoles(mode) {
  if (mode === 'two-source') return [...contributors];
  if (mode === 'four-source') return [...contributors, ...checks];
  throw new Error('invalid review mode');
}

export function newWork(workId, options = {}, now = Date.now()) {
  if (!validId(workId)) throw new Error('invalid work ID');
  const reviewMode = reviewModeOf(options ?? {});
  if (!reviewMode) throw new Error('invalid review mode');
  const budget = { parallel: 2, ...options };
  delete budget.reviewMode;
  for (const [k,v] of Object.entries(budget))
    if (!['parallel','fixes','reviews','infraRetries','minutes'].includes(k) ||
        !Number.isSafeInteger(v) || v < (['parallel','reviews','minutes'].includes(k) ? 1 : 0))
      throw new Error('invalid budget');
  if (!validStart(reviewMode, now)) throw new Error('invalid deadline');
  const deadline = budget.minutes === undefined ? null : now + budget.minutes * 60000;
  if (deadline !== null && !Number.isSafeInteger(deadline)) throw new Error('invalid deadline');
  return bindMode({ workId, reviewMode, budget, start: now, deadline, attempts: [] });
}

// 実装や調査の入力となった検査を、失効した過去の試行も含めて辿る。
function inputTarget(attempts, dependsOn) {
  const inputs = new Set(dependsOn);
  let inherited;
  for (let i = attempts.length - 1; i >= 0 && inputs.size; i--) {
    const a = attempts[i];
    if (!inputs.delete(a.id)) continue;
    if (checks.includes(a.role)) {
      // 旧台帳の混在入力は失効扱いにし、対象を揃える修正は妨げない。
      if (inherited && inherited !== a.targetId) return null;
      inherited = a.targetId;
    }
    for (const dep of a.dependsOn) inputs.add(dep);
  }
  return inherited;
}

// 対象の全検査を揃えるのに不足する枠。失敗・停止だけが同じ対象で障害枠を使える。
function missingChecks(attempts, budget, latest, target) {
  const ready = currentDependencies(attempts, latest, target);
  let missing = 0, retries = 0;
  // 実装の修正、QA の再検査、独立レビューはそれぞれ別の枠を使う。
  for (const roles of [writers, ['harness-qa'], ['harness-reviewer']]) {
    const review = roles.includes('harness-reviewer');
    const limit = review ? budget.reviews : budget.fixes;
    if (limit === undefined) continue;
    const used = attempts.filter(a => roles.includes(a.role) &&
      (review ? a.kind !== 'infra-retry' : a.kind === 'fix')).length;
    // QA は再検査のみ、独立レビューは初回の全体検査も枠を使う。
    let needed = used, retryable = 0;
    if (review && !latest.has(taskKey('harness-reviewer', 'harness-reviewer'))) needed++;
    for (const a of latest.values()) {
      if (!roles.includes(a.role)) continue;
      const input = writers.includes(a.role) ? inputTarget(attempts, a.dependsOn) : a.targetId;
      const same = input === undefined || input === target;
      if (same && (ready.has(a.id) || (a.state === 'running' && a.dependsOn.every(id => ready.has(id))))) continue;
      needed++;
      if (same && ['failed','stopped'].includes(a.state)) retryable++;
    }
    const gap = Math.max(0, needed - limit);
    missing += Math.max(0, gap - retryable);
    retries += Math.min(gap, retryable);
  }
  const usedRetries = attempts.filter(a => a.kind === 'infra-retry').length;
  return missing + Math.max(0, usedRetries + retries - (budget.infraRetries ?? Infinity));
}

// 検査の予約は指定対象で判定する。入力の交代時は、既存の対象のどれかに
// 全員の証拠を揃えられればよい。異なる対象の成功を合算しない。
function minimumMissing(attempts, budget, target) {
  const latest = latestTrials(attempts);
  if (target) return missingChecks(attempts, budget, latest, target);
  const targets = new Set([...latest.values()].filter(a => checks.includes(a.role)).map(a => a.targetId));
  let minimum = Infinity;
  for (const id of targets) {
    minimum = Math.min(minimum, missingChecks(attempts, budget, latest, id));
    if (!minimum) break;
  }
  return targets.size ? minimum : missingChecks(attempts, budget, latest);
}

// every と map は空きを飛ばす。予約で検証した値だけを判定と記録に使う。
function reservationEntries(values, normalize) {
  const entries = [];
  for (let i = 0, length = values.length; i < length; i++) {
    if (!Object.hasOwn(values, i)) throw new Error('missing reservation entry');
    entries.push(normalize(values[i]));
  }
  return entries;
}

// agent は親が実際の担当に割り当てる一貫した識別子。OS の隔離や本人性の証明は行わない。
export function reserve(work, {
  id, role, agent, task = role, kind = 'initial', writes = [], checkout = 'shared', dependsOn = [], progress, targetId,
  artifactWorktree
}, now = Date.now()) {
  const { attempts, budget, deadline } = work;
  const mode = reviewModeOf(work);
  const validRole = mode && ledgerRoles(mode).includes(role);
  if (!mode || (mode === 'two-source' && (!validRole || !contributorsOnly(attempts))))
    throw new Error('invalid role for review mode');
  if (mode === 'two-source' && !validStart(mode, work.start)) throw new Error('invalid start');
  if (!Number.isSafeInteger(now) || now < work.start || (deadline !== null && now >= deadline)) throw new Error('deadline reached');
  if (!validId(id) || attempts.some(a => a.id === id)) throw new Error('attempt already used or invalid');
  if (!validId(agent) || !validId(task) || !validId(checkout) ||
      !validRole || !['initial','fix','infra-retry'].includes(kind))
    throw new Error('unknown role or attempt');
  if (!Array.isArray(writes) || (!writers.includes(role) && writes.length)) throw new Error('read-only role');
  if (checks.includes(role) && !digest(targetId)) throw new Error('review target required');
  const latest = latestTrials(attempts);
  latest.delete(taskKey(role, task));
  const target = checks.includes(role) ? targetId : undefined;
  const ready = currentDependencies(attempts, latest, target);
  if (!Array.isArray(dependsOn)) throw new Error('dependency not completed');
  const dependencies = reservationEntries(dependsOn, dep => {
    if (!ready.has(dep)) throw new Error('dependency not completed');
    return dep;
  });
  const inherited = target ?? inputTarget(attempts, dependencies);
  if (inherited === null) throw new Error('dependency target mismatch');
  const owners = reservationEntries(writes, p => relativeName(p).toLowerCase());
  const active = attempts.filter(a => a.state === 'running');
  if (active.length >= budget.parallel) throw new Error('parallel limit reached');
  if (active.some(a => a.writes.some(w => owners.some(o => collides(w,o))))) throw new Error('overlapping ownership');
  if (owners.length && active.some(a => a.writes.length && a.checkout === checkout.toLowerCase()))
    throw new Error('one writer per checkout');
  const sameTask = attempts.filter(a => a.role === role && a.task === task);
  if (checks.includes(role) && kind === 'fix' && !sameTask.length)
    throw new Error('recheck requires a prior attempt for the same task');
  if (sameTask.some(a => a.state === 'running')) throw new Error('task already running');
  if (kind === 'initial' && sameTask.length) throw new Error('initial attempt already used');
  const limitReached = (key, match) => budget[key] !== undefined && attempts.filter(match).length >= budget[key];
  if (checks.includes(role) || writers.includes(role)) {
    const otherCheck = [...latest.values()].some(a => checks.includes(a.role) && a.agent === agent);
    if (otherCheck || (checks.includes(role) && attempts.some(a => writers.includes(a.role) && a.agent === agent)))
      throw new Error('independent check required');
  }
  if (role === 'harness-reviewer' && kind !== 'infra-retry' &&
      limitReached('reviews',a=>a.role === role && a.kind !== 'infra-retry')) throw new Error('review limit reached');
  if (kind === 'fix' && role === 'harness-qa' &&
      limitReached('fixes',a=>a.role === role && a.kind === kind)) throw new Error('recheck limit reached');
  if (kind === 'fix' && writers.includes(role) &&
      limitReached('fixes',a=>a.kind === kind && writers.includes(a.role))) throw new Error('fix limit reached');
  if (kind === 'infra-retry' && limitReached('infraRetries',a=>a.kind === kind)) throw new Error('retry limit reached');
  if (kind === 'infra-retry') {
    const previous = sameTask.at(-1);
    if (!previous || !['failed','stopped'].includes(previous.state) || previous.targetId !== targetId ||
        (!target && inputTarget(attempts, previous.dependsOn) !== inherited))
      throw new Error('infra retry requires an unsuccessful attempt on the same target');
  }
  if ((kind !== 'initial' || progress !== undefined) && (!digest(progress) || sameTask.some(a=>a.progress===progress)))
    throw new Error('new progress evidence required');
  const attempt = { id, role, agent, task, kind, writes: owners, checkout: checkout.toLowerCase(),
    dependsOn: dependencies, started: now, state: 'running', progress, targetId };
  // 既存の不足を理由に無関係な予約を止めない。入力の交代による依存失効も含める。
  if ((budget.reviews !== undefined || budget.fixes !== undefined) &&
      (checks.includes(role) || sameTask.at(-1)?.state === 'completed' ||
       (writers.includes(role) && kind !== 'infra-retry'))) {
    const after = minimumMissing([...attempts, attempt], budget, target);
    if (after && after > minimumMissing(attempts, budget)) throw new Error('review limit reached or dependent work limit reached');
  }
  if (artifactWorktree !== undefined) {
    if (typeof artifactWorktree !== 'string' || !path.isAbsolute(artifactWorktree))
      throw new Error('artifact Worktree must be an absolute Git root');
    const identity = worktreeIdentity(artifactWorktree);
    attempt.artifactWorktree = identity.root;
    attempt.artifactWorktreeId = identity.id;
  }
  attempts.push(attempt);
}

export function settle(work, id, state, now = Date.now()) {
  const a = work.attempts.find(a => a.id === id);
  settleAttempt(a, work.deadline, state, now);
}

function settleAttempt(a, deadline, state, now) {
  if (!a || a.state !== 'running' || !['completed','failed','stopped'].includes(state) ||
      !Number.isSafeInteger(now) || now < a.started) throw new Error('unknown or settled attempt');
  a.state = deadline !== null && now > deadline ? 'stopped' : state;
  a.ended = now;
}

function resolveLedgerDirectory(directory, { create = false } = {}) {
  if (typeof directory !== 'string' || !directory.length) throw new TypeError('expected nonempty ledger directory');
  return unlinkedPath(localPath(directory, { allowRelative: true }), { kind: 'directory', create });
}

export function readLedger(directory) {
  let root;
  try { root = resolveLedgerDirectory(directory); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const file = path.join(root, 'work.json');
  const stat = lstatSync(file,{throwIfNoEntry:false});
  if (stat && !stat.isFile()) throw new Error('expected ledger file');
  if (!stat) return null;
  const work = JSON.parse(readFileSync(file,'utf8'));
  if (!ledgerRecord(work)) throw new Error('invalid ledger');
  return bindMode(work);
}

// 初回と再開の判断はロック内で行い、違う仕事には変更処理を渡さない。
export function createLedger(directory, workId, options, now) {
  return updateLedger(directory, previous => {
    if (previous) throw new Error('ledger already exists');
    return newWork(workId, options, now);
  });
}

export function resumeLedger(directory, workId, change) {
  return updateLedger(directory, previous => {
    if (!previous || !validId(workId) || previous.workId !== workId) throw new Error('expected work not found');
    return change(previous);
  });
}

// 既存の予約は順序も含めて保持する。実行中の回収だけは settle と同じ規則で認める。
function checkContinuation(original, saved) {
  const { attempts, ...header } = original;
  const { attempts: next, ...nextHeader } = saved;
  if (!isDeepStrictEqual(header, nextHeader) || !Array.isArray(attempts) ||
      !Array.isArray(next) || next.length < attempts.length) throw new Error('invalid ledger continuation');
  const ids = new Set();
  for (const [i, attempt] of next.entries()) {
    if (!validId(attempt?.id) || ids.has(attempt.id)) throw new Error('attempt already used or invalid');
    ids.add(attempt.id);
    if (i >= attempts.length) continue;
    const before = attempts[i];
    if (before.state === 'running' && attempt.state !== 'running')
      settleAttempt(before, original.deadline, attempt.state, attempt.ended);
    if (!isDeepStrictEqual(before, attempt)) throw new Error('invalid attempt history');
  }
}

// 親が管理する専用ディレクトリ。古いロックは先行処理の終了を確認してから手動で回収する。
export function updateLedger(directory, change) {
  directory = resolveLedgerDirectory(directory, { create: true });
  const lock = path.join(directory,'parent.lock'), file = path.join(directory,'work.json');
  const fd = openSync(lock,'wx');
  const next = file + '.' + randomUUID();
  try {
    const previous = readLedger(directory);
    const updated = change(previous);
    const serialized = JSON.stringify(updated, null, 2);
    const saved = JSON.parse(serialized);
    if (!ledgerRecord(updated) || !ledgerRecord(saved)) throw new Error('invalid ledger');
    if (!reviewModeOf(updated) || storedMode(updated) !== storedMode(saved))
      throw new Error('invalid change of review mode');
    if (!validId(saved.workId) || updated.workId !== saved.workId) throw new Error('invalid work ID');
    // change は previous 自体も変更できる。ロック中の原本と実際に保存する JSON を照合する。
    if (previous) checkContinuation(readLedger(directory), saved);
    bindMode(updated);
    writeFileSync(next, serialized,{flag:'wx',flush:true,mode:0o600});
    renameSync(next,file);
    return updated;
  } finally { rmSync(next,{force:true}); closeSync(fd); rmSync(lock); }
}

export function finish(input) {
  const { problems, findingSummary } = assessEvidence(input, reviewContext(input.work));
  return { status: problems.length ? '未完了・判断待ち' : '技術完了・受け入れ待ち', problems,
    resume: problems.length ? '原因・残件を確定し、修正や復旧を確認して必須証拠を取り直す' : null,
    ...(findingSummary && { findingSummary }) };
}

export function retrospective(observations) {
  const byCause = new Map();
  for (const o of observations) {
    if (!o.cause || !o.proposal || !o.measure || !o.impact || !o.evidence?.length || o.unresolvedMajor) continue;
    const old = byCause.get(o.cause);
    if (old) old.evidence = [...new Set([...old.evidence,...o.evidence])];
    else byCause.set(o.cause,{ cause:o.cause, impact:o.impact, evidence:[...new Set(o.evidence)],
      proposal:o.proposal, measure:o.measure, status:'提案・承認待ち' });
  }
  return [...byCause.values()];
}
