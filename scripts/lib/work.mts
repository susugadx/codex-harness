import { closeSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { localPath, relativeName, unlinkedPath, worktreeIdentity } from './target.mjs';
import { checks, writers, involved, currentDependencies, dependenciesReady, digest, latestTrials,
  hasWrites, ledgerRecord, list, namedTrials, taskKey, terminalTrialState, validId, validStart, validTrialKind, validTrialRole } from './work-trials.mjs';
import { activeEdit, bindEdit, editHistory, collectChanges, verifyEditTarget } from './edit-evidence.mjs';
import { assessEvidence } from './review-checks.mjs';
import { checkLedgerGrowth } from './space-book.mjs';

import type { DependencyTrial, ReviewMode, SavedTrial, TrialKind, TrialRole, TerminalState } from './work-trials.mjs';
import type { EditRequest } from './edit-evidence.mjs';
import type { EvidenceInput } from './review-checks.mjs';
import type { ReviewContext } from './review-sources.mjs';

// 読込で判明するのはオブジェクトであることだけ。各操作が必要な欄を照合する。
export interface LedgerFields {
  workId?: unknown; reviewMode?: unknown; editBase?: unknown; editRef?: unknown;
  start?: unknown; deadline?: unknown; budget?: unknown; attempts?: unknown;
}
interface Budget {
  parallel: number; minutes?: number; fixes?: number; reviews?: number; infraRetries?: number;
}
type BudgetFields = { [K in keyof Budget]?: unknown };
interface WorkOptions extends Partial<Budget> {
  reviewMode?: ReviewMode; editBase?: string; editRef?: string;
}
interface Attempt extends DependencyTrial {
  agent: string; checkout: string; writes: string[]; kind: TrialKind; started: number;
  ended?: number; progress?: string; design?: true; startsClean?: boolean;
  changes?: ReturnType<typeof collectChanges>; artifactWorktree?: string; artifactWorktreeId?: string;
}
export interface NewLedger {
  workId: string; reviewMode: ReviewMode; editBase?: string; editRef?: string;
  budget: Budget; start: number; deadline: number | null; attempts: Attempt[];
}
export interface Reservation {
  id: string; role: TrialRole; agent: string; task?: string; kind?: TrialKind; writes?: readonly string[];
  checkout?: string; dependsOn?: readonly string[]; progress?: string; targetId?: string;
  artifactWorktree?: string; editRoot?: string; takeover?: string; design?: true;
}
type LedgerChange<T> = (previous: LedgerFields | null) => T;

const isCheck = (role: string) => checks.some(name => name === role);
const isWriter = (role: string) => writers.some(name => name === role);
const unsuccessful = (state: unknown) => state === 'failed' || state === 'stopped';

export { ledgerRoles, validId } from './work-trials.mjs';
// 所有権は Git の綴りに限定し、並行時の衝突は従来どおり大小を問わず止める。
function collides(left: string, right: string) {
  const a = left.toLowerCase(), b = right.toLowerCase();
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

// 旧台帳の保存形式や試行の追記を変えず、保存を介さない利用でも同じ仕事の方式を照合する。
const initialModes = new WeakMap<object, { mode: unknown; editBase: unknown; editRef: unknown }>();
const unmarked = Symbol('unmarked');
const storedMode = (work: LedgerFields) => Object.hasOwn(work, 'reviewMode') ? work.reviewMode : unmarked;
function bindMode<T extends LedgerFields>(work: T) {
  initialModes.set(work, { mode: storedMode(work), editBase: work.editBase, editRef: work.editRef });
  return work;
}

// 元の方式で原文を解釈し、現在の値との一致は予約・完了の条件として別に判定する。
function reviewContext(work: LedgerFields): ReviewContext {
  const current = storedMode(work);
  const initial = initialModes.get(work);
  const original = initial ? initial.mode : current;
  const recorded = original !== unmarked;
  const mode = recorded ? original : 'four-source';
  const known = mode === 'two-source' || mode === 'four-source';
  const sameBase = !initial || (initial.editBase === work.editBase && initial.editRef === work.editRef);
  return { mode: known ? mode : null, recorded, valid: known && current === original && sameBase };
}

export function reviewModeOf(work: LedgerFields) {
  const { mode, valid } = reviewContext(work);
  return valid ? mode : null;
}

// 適用する方式が同じでも、記録のない旧台帳を明示の4経路に書き換えない。
export function sameReviewMode(left: unknown, right: unknown) {
  return ledgerRecord(left) && ledgerRecord(right) &&
    reviewModeOf(left) !== null && reviewModeOf(right) !== null && storedMode(left) === storedMode(right);
}

export function newWork(workId: string, options: WorkOptions | null = {}, now = Date.now()): NewLedger {
  if (!validId(workId)) throw new Error('invalid work ID');
  const reviewMode = reviewModeOf(options ?? {});
  if (!reviewMode) throw new Error('invalid review mode');
  const budget = { parallel: 2, ...options };
  delete budget.reviewMode;
  const edit: { editBase?: string; editRef?: string } = {};
  if (Object.hasOwn(budget, 'editBase')) {
    if (typeof budget.editBase !== 'string' || !/^[a-f0-9]{40}$/.test(budget.editBase))
      throw new Error('invalid edit base');
    edit.editBase = budget.editBase;
    delete budget.editBase;
    if (Object.hasOwn(budget, 'editRef')) {
      if (typeof budget.editRef !== 'string' || !budget.editRef.startsWith('refs/remotes/'))
        throw new Error('invalid upstream ref');
      edit.editRef = budget.editRef;
      delete budget.editRef;
    }
  }
  for (const [k,v] of Object.entries(budget))
    if (!['parallel','fixes','reviews','infraRetries','minutes'].includes(k) ||
        typeof v !== 'number' || !Number.isSafeInteger(v) || v < (['parallel','reviews','minutes'].includes(k) ? 1 : 0))
      throw new Error('invalid budget');
  if (!validStart(reviewMode, now)) throw new Error('invalid deadline');
  const deadline = budget.minutes === undefined ? null : now + budget.minutes * 60000;
  if (deadline !== null && !Number.isSafeInteger(deadline)) throw new Error('invalid deadline');
  return bindMode({ workId, reviewMode, ...edit, budget, start: now, deadline, attempts: [] });
}

// 実装や調査の入力となった検査を、失効した過去の試行も含めて辿る。
function inputTarget(attempts: SavedTrial[], dependsOn: unknown) {
  if (dependsOn != null && !list(dependsOn) && typeof dependsOn !== 'string')
    throw new TypeError('expected iterable dependencies');
  const inputs = new Set<unknown>(dependsOn);
  let inherited: unknown;
  for (let i = attempts.length - 1; i >= 0 && inputs.size; i--) {
    const a = attempts[i];
    if (!inputs.delete(a.id)) continue;
    if (isCheck(a.role)) {
      // 旧台帳の混在入力は失効扱いにし、対象を揃える修正は妨げない。
      if (inherited && inherited !== a.targetId) return null;
      inherited = a.targetId;
    }
    if (!list(a.dependsOn)) return null;
    for (const dep of a.dependsOn) inputs.add(dep);
  }
  return inherited;
}

// 対象の全検査を揃えるのに不足する枠。失敗・停止だけが同じ対象で障害枠を使える。
function missingChecks(attempts: SavedTrial[], budget: BudgetFields, latest: Map<string, SavedTrial>, target?: unknown) {
  const ready = currentDependencies(attempts, latest, target);
  let missing = 0, retries = 0;
  // 実装の修正、QA の再検査、独立レビューはそれぞれ別の枠を使う。
  const groups: readonly (readonly string[])[] = [writers, ['harness-qa'], ['harness-reviewer']];
  for (const roles of groups) {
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
      const input = isWriter(a.role) ? inputTarget(attempts, a.dependsOn) : a.targetId;
      const same = input === undefined || input === target;
      if (same && (ready.has(a.id) || (a.state === 'running' && dependenciesReady(a.dependsOn, ready)))) continue;
      needed++;
      if (same && unsuccessful(a.state)) retryable++;
    }
    const gap = Math.max(0, needed - Number(limit));
    missing += Math.max(0, gap - retryable);
    retries += Math.min(gap, retryable);
  }
  const usedRetries = attempts.filter(a => a.kind === 'infra-retry').length;
  return missing + Math.max(0, usedRetries + retries - Number(budget.infraRetries ?? Infinity));
}

// 検査の予約は指定対象で判定する。入力の交代時は、既存の対象のどれかに
// 全員の証拠を揃えられればよい。異なる対象の成功を合算しない。
function minimumMissing(attempts: SavedTrial[], budget: BudgetFields, target?: unknown) {
  const latest = latestTrials(attempts);
  if (target) return missingChecks(attempts, budget, latest, target);
  const targets = new Set([...latest.values()].filter(a => isCheck(a.role)).map(a => a.targetId));
  let minimum = Infinity;
  for (const id of targets) {
    minimum = Math.min(minimum, missingChecks(attempts, budget, latest, id));
    if (!minimum) break;
  }
  return targets.size ? minimum : missingChecks(attempts, budget, latest);
}

// every と map は空きを飛ばす。予約で検証した値だけを判定と記録に使う。
function reservationEntries<T>(values: readonly T[], normalize: (value: T) => string) {
  const entries: string[] = [];
  for (let i = 0, length = values.length; i < length; i++) {
    if (!Object.hasOwn(values, i)) throw new Error('missing reservation entry');
    entries.push(normalize(values[i]));
  }
  return entries;
}

// agent は親が実際の担当に割り当てる一貫した識別子。OS の隔離や本人性の証明は行わない。
export function reserve(work: LedgerFields, {
  id, role, agent, task = role, kind = 'initial', writes = [], checkout, dependsOn = [], progress, targetId,
  artifactWorktree, editRoot, takeover, design
}: Reservation, now = Date.now()) {
  const { attempts: raw, deadline } = work;
  if (checkout === undefined && !(work.editBase && writes?.length)) checkout = 'shared';
  const mode = reviewModeOf(work);
  const validRole = validTrialRole(mode, role);
  if (!mode || (mode === 'two-source' && !validRole)) throw new Error('invalid role for review mode');
  if (!list(raw)) throw new TypeError('attempts is not iterable');
  const saved = raw;
  for (const attempt of saved) {
    if (!ledgerRecord(attempt) || !validTrialRole(mode, attempt.role)) throw new Error('invalid role in saved trials for review mode');
  }
  if (mode === 'two-source' && !validStart(mode, work.start)) throw new Error('invalid start');
  if (!Number.isSafeInteger(now) || now < Number(work.start) || (deadline !== null && now >= Number(deadline))) throw new Error('deadline reached');
  if (!validId(id) || saved.some(a => ledgerRecord(a) && a.id === id)) throw new Error('attempt already used or invalid');
  if (!validId(agent) || !validId(task) || !validId(checkout) ||
      !validRole || !validTrialKind(kind))
    throw new Error('unknown role or attempt');
  if (!list(writes) || (!isWriter(role) && writes.length)) throw new Error('read-only role');
  if (isCheck(role) && !digest(targetId)) throw new Error('review target required');
  namedTrials(saved);
  const attempts: SavedTrial[] = saved;
  const latest = latestTrials(attempts);
  const prior = latest.get(taskKey('worker', task));
  if (takeover !== undefined) {
    if (!work.editBase || role !== 'parent' || kind !== 'fix' || !prior || takeover !== prior.id ||
        !unsuccessful(prior.state) || !hasWrites(prior.writes) ||
        prior.checkout !== checkout.toLowerCase() || !writes.length)
      throw new Error('invalid takeover');
    latest.delete(taskKey('worker', task));
  }
  latest.delete(taskKey(role, task));
  const target = isCheck(role) ? targetId : undefined;
  const ready = currentDependencies(attempts, latest, target);
  if (!list(dependsOn)) throw new Error('dependency not completed');
  const dependencies = reservationEntries<string>(dependsOn, dep => {
    if (!ready.has(dep)) throw new Error('dependency not completed');
    return dep;
  });
  const inherited = target ?? inputTarget(attempts, dependencies);
  if (inherited === null) throw new Error('dependency target mismatch');
  const owners = reservationEntries<string>(writes, work.editBase ? relativeName : p => relativeName(p).toLowerCase());
  const active = attempts.filter(a => a.state === 'running');
  if (work.budget == null) throw new TypeError('expected budget');
  const budget: BudgetFields = typeof work.budget === 'object' ? work.budget : {};
  if (active.length >= Number(budget.parallel)) throw new Error('parallel limit reached');
  if (active.some(a => {
    if (!list(a.writes)) throw new TypeError('a.writes.some is not a function');
    return a.writes.some(w => owners.some(o => {
      if (typeof w !== 'string') throw new TypeError('left.toLowerCase is not a function');
      return collides(w,o);
    }));
  })) throw new Error('overlapping ownership');
  if (owners.length && active.some(a => hasWrites(a.writes) && a.checkout === checkout.toLowerCase()))
    throw new Error('one writer per checkout');
  const sameTask = attempts.filter(a => a.role === role && a.task === task);
  if (isCheck(role) && kind === 'fix' && !sameTask.length)
    throw new Error('recheck requires a prior attempt for the same task');
  if (sameTask.some(a => a.state === 'running')) throw new Error('task already running');
  if (kind === 'initial' && sameTask.length) throw new Error('initial attempt already used');
  const limitReached = (key: 'reviews' | 'fixes' | 'infraRetries', match: (a: SavedTrial) => boolean) =>
    budget[key] !== undefined && attempts.filter(match).length >= Number(budget[key]);
  if (design !== undefined && (role !== 'explorer' || design !== true)) throw new Error('invalid design role');
  if (isCheck(role) || isWriter(role) || design) {
    const otherCheck = [...latest.values()].some(a => isCheck(a.role) && a.agent === agent);
    if (otherCheck || (isCheck(role) && attempts.some(a => involved(a) && a.agent === agent)))
      throw new Error('independent check required');
  }
  if (role === 'harness-reviewer' && kind !== 'infra-retry' &&
      limitReached('reviews',a=>a.role === role && a.kind !== 'infra-retry')) throw new Error('review limit reached');
  if (kind === 'fix' && role === 'harness-qa' &&
      limitReached('fixes',a=>a.role === role && a.kind === kind)) throw new Error('recheck limit reached');
  if (kind === 'fix' && isWriter(role) &&
      limitReached('fixes',a=>a.kind === kind && isWriter(a.role))) throw new Error('fix limit reached');
  if (kind === 'infra-retry' && limitReached('infraRetries',a=>a.kind === kind)) throw new Error('retry limit reached');
  if (kind === 'infra-retry') {
    const previous = sameTask.at(-1);
    if (!previous || !unsuccessful(previous.state) || previous.targetId !== targetId ||
        (!target && inputTarget(attempts, previous.dependsOn) !== inherited))
      throw new Error('infra retry requires an unsuccessful attempt on the same target');
  }
  if ((kind !== 'initial' || progress !== undefined) && (!digest(progress) || sameTask.some(a=>a.progress===progress)))
    throw new Error('new progress evidence required');
  const attempt: Attempt = { id, role, agent, task, kind, writes: owners, checkout: checkout.toLowerCase(),
    dependsOn: dependencies, started: now, state: 'running', progress, targetId };
  if (design) attempt.design = true;
  if (takeover !== undefined) attempt.takeover = takeover;
  if (work.editBase) {
    if (owners.length) {
      if (typeof editRoot !== 'string') throw new TypeError('expected Git root');
      bindEdit(work, attempt, editRoot);
    }
    editHistory([...attempts, attempt]);
  }
  // 既存の不足を理由に無関係な予約を止めない。入力の交代による依存失効も含める。
  if ((budget.reviews !== undefined || budget.fixes !== undefined) &&
      (isCheck(role) || sameTask.at(-1)?.state === 'completed' ||
       (isWriter(role) && kind !== 'infra-retry'))) {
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

// 編集開始・再開時は保存済みの予約を参照する。記録の写しを受け取らない。
export function checkEdit(directory: string, request: EditRequest) {
  const work = readLedger(directory);
  if (!work) throw new Error('unverified edit ownership');
  const attempt = activeEdit(work, request, Date.now());
  return { workId: work.workId, start: work.start, attempt };
}

// 編集の追加・回収はロック内で実物を照合する。外で作った試行を後から保存させない。
function editLedger(directory: string, workId: unknown, change: (work: LedgerFields) => void) {
  return writeLedger(directory, work => {
    if (!work?.editBase || work.workId !== workId) throw new Error('expected edit ledger');
    change(work);
    return work;
  }, true);
}

export function reserveEdit(directory: string, workId: string, request: Reservation) {
  return editLedger(directory, workId, work => {
    reserve(work, request);
    namedTrials(work.attempts);
    if (!work.attempts.at(-1)?.editTree) throw new Error('expected writer');
  });
}

export function settleEdit(directory: string, ticket: ReturnType<typeof checkEdit>, root: string, state: TerminalState, recheck?: string) {
  return editLedger(directory, ticket.workId, work => {
    namedTrials(work.attempts);
    const a = work.attempts.find(row => row.id === ticket.attempt.id);
    if (!a?.editTree || ticket.start !== work.start || !isDeepStrictEqual(ticket.attempt, a))
      throw new Error('expected edit reservation');
    const changes = collectChanges(work, a, root);
    settleAttempt(a, work.deadline, state, Date.now());
    if (recheck !== undefined && a.state === 'completed') {
      if (!digest(recheck)) throw new Error('invalid recheck evidence');
      changes.recheck = recheck;
    }
    a.changes = changes;
  });
}

export function checkEditTarget(directory: string, workId: string, root: string, scope: readonly string[], base?: string) {
  const work = readLedger(directory);
  if (!work || work.workId !== workId) throw new Error('expected work not found');
  return verifyEditTarget(work, root, scope, base);
}

export function settle(work: LedgerFields, id: string, state: TerminalState, now = Date.now()) {
  if (!list(work.attempts)) throw new TypeError('work.attempts.find is not a function');
  const a = work.attempts.find((row): row is SettlementFields => {
    if (row == null) throw new TypeError("Cannot read properties of " + row + " (reading 'id')");
    return ledgerRecord(row) && row.id === id;
  });
  if (a?.editTree) throw new Error('use settleEdit');
  settleAttempt(a, work.deadline, state, now);
}

interface SettlementFields {
  state?: unknown; started?: unknown; ended?: unknown; editTree?: unknown;
}

function settleAttempt(a: SettlementFields | undefined, deadline: unknown, state: unknown, now: unknown) {
  if (!a || a.state !== 'running' || !terminalTrialState(state) ||
      typeof now !== 'number' || !Number.isSafeInteger(now) || now < Number(a.started)) throw new Error('unknown or settled attempt');
  a.state = deadline !== null && now > Number(deadline) ? 'stopped' : state;
  a.ended = now;
}

function resolveLedgerDirectory(directory: string, { create = false } = {}) {
  if (typeof directory !== 'string' || !directory.length) throw new TypeError('expected nonempty ledger directory');
  return unlinkedPath(localPath(directory, { allowRelative: true }), { kind: 'directory', create });
}

export function readLedger(directory: string): LedgerFields | null {
  let root: string;
  try { root = resolveLedgerDirectory(directory); }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null; throw error; }
  const file = path.join(root, 'work.json');
  const stat = lstatSync(file,{throwIfNoEntry:false});
  if (stat && !stat.isFile()) throw new Error('expected ledger file');
  if (!stat) return null;
  const work: unknown = JSON.parse(readFileSync(file,'utf8'));
  if (!ledgerRecord(work)) throw new Error('invalid ledger');
  return bindMode(work);
}

// 初回と再開の判断はロック内で行い、違う仕事には変更処理を渡さない。
export function createLedger(directory: string, workId: string, options?: WorkOptions | null, now?: number) {
  return updateLedger(directory, previous => {
    if (previous) throw new Error('ledger already exists');
    return newWork(workId, options, now);
  });
}

export function resumeLedger<T extends LedgerFields>(directory: string, workId: string, change: (work: LedgerFields) => T) {
  return updateLedger(directory, previous => {
    if (!previous || !validId(workId) || previous.workId !== workId) throw new Error('expected work not found');
    return change(previous);
  });
}

// 既存の予約は順序も含めて保持する。実行中の回収だけは settle と同じ規則で認める。
function checkContinuation(original: LedgerFields | null, saved: LedgerFields, editing: boolean) {
  if (!original) throw new Error('invalid ledger continuation');
  const { attempts, ...header } = original;
  const { attempts: rows, ...nextHeader } = saved;
  if (!isDeepStrictEqual(header, nextHeader) || !list(attempts) ||
      !list(rows) || rows.length < attempts.length) throw new Error('invalid ledger continuation');
  const ids = new Set<string>();
  namedTrials(rows);
  const next: SavedTrial[] = rows;
  for (const [i, attempt] of next.entries()) {
    if (!validId(attempt?.id) || ids.has(attempt.id)) throw new Error('attempt already used or invalid');
    ids.add(attempt.id);
    if (i >= attempts.length) {
      if (original.editBase && (hasWrites(attempt.writes) || Object.hasOwn(attempt, 'editTree') ||
          Object.hasOwn(attempt, 'startsClean') || Object.hasOwn(attempt, 'changes') || Object.hasOwn(attempt, 'takeover')) &&
          (!editing || !attempt.editTree || attempt.state !== 'running'))
        throw new Error('save edit before collection');
      continue;
    }
    const before: unknown = attempts[i];
    if (!ledgerRecord(before)) throw new Error('invalid attempt history');
    if (before.state === 'running' && attempt.state !== 'running') {
      settleAttempt(before, original.deadline, attempt.state, attempt.ended);
      if (before.editTree) {
        if (!editing) throw new Error('use settleEdit');
        before.changes = attempt.changes;
      }
    }
    if (!isDeepStrictEqual(before, attempt)) throw new Error('invalid attempt history');
  }
}

// 親が管理する専用ディレクトリ。古いロックは先行処理の終了を確認してから手動で回収する。
export function updateLedger<T extends LedgerFields>(directory: string, change: LedgerChange<T>) {
  return writeLedger(directory, change, false);
}

function writeLedger<T extends LedgerFields>(directory: string, change: LedgerChange<T>, editing: boolean) {
  directory = resolveLedgerDirectory(directory, { create: true });
  const lock = path.join(directory,'parent.lock'), file = path.join(directory,'work.json');
  const fd = openSync(lock,'wx');
  const next = file + '.' + randomUUID();
  try {
    const previous = readLedger(directory);
    const updated = change(previous);
    const serialized = JSON.stringify(updated, null, 2);
    const saved: unknown = JSON.parse(serialized);
    if (!ledgerRecord(updated) || !ledgerRecord(saved)) throw new Error('invalid ledger');
    if (!reviewModeOf(updated) || storedMode(updated) !== storedMode(saved))
      throw new Error('invalid change of review mode');
    if (!validId(saved.workId) || updated.workId !== saved.workId) throw new Error('invalid work ID');
    namedTrials(saved.attempts);
    // change は previous 自体も変更できる。ロック中の原本と実際に保存する JSON を照合する。
    if (previous) checkContinuation(readLedger(directory), saved, editing);
    else if (saved.editBase && saved.attempts.length) throw new Error('create edit ledger before reservation');
    bindMode(updated);
    if (previous) checkLedgerGrowth(directory, serialized);
    writeFileSync(next, serialized,{flag:'wx',flush:true,mode:0o600});
    renameSync(next,file);
    return updated;
  } finally { rmSync(next,{force:true}); closeSync(fd); rmSync(lock); }
}

export function finish(input: EvidenceInput) {
  const { problems, findingSummary } = assessEvidence(input, reviewContext(input.work));
  const decision = problems.length
    ? { status: '未完了・判断待ち', problems, resume: '原因・残件を確定し、修正や復旧を確認して必須証拠を取り直す' } as const
    : { status: '技術完了・受け入れ待ち', problems, resume: null } as const;
  return { ...decision, ...(findingSummary && { findingSummary }) };
}

interface Proposal {
  cause: string; impact: string; evidence: string[]; proposal: string; measure: string; status: '提案・承認待ち';
}
type Observation = Partial<Omit<Proposal, 'status'>> & { unresolvedMajor?: boolean };

export function retrospective(observations: readonly Observation[]) {
  const byCause = new Map<string, Proposal>();
  for (const o of observations) {
    if (!o.cause || !o.proposal || !o.measure || !o.impact || !o.evidence?.length || o.unresolvedMajor) continue;
    const old = byCause.get(o.cause);
    if (old) old.evidence = [...new Set([...old.evidence,...o.evidence])];
    else byCause.set(o.cause,{ cause:o.cause, impact:o.impact, evidence:[...new Set(o.evidence)],
      proposal:o.proposal, measure:o.measure, status:'提案・承認待ち' });
  }
  return [...byCause.values()];
}
