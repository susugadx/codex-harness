import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { relativeName, sha256 } from './target.mjs';

export const defaults = Object.freeze({ parallel: 2 });
const limitNames = ['parallel','fixes','reviews','infraRetries','minutes'];
const idleMs = 30 * 60000;

export function newWork(workId, limits = {}, now = Date.now()) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(workId)) throw new Error('invalid work ID');
  const budget = { ...defaults, ...limits };
  for (const [k,v] of Object.entries(budget))
    if (!limitNames.includes(k) || !Number.isSafeInteger(v) || v < (['parallel','reviews','minutes'].includes(k) ? 1 : 0))
      throw new Error('invalid budget');
  const deadline = budget.minutes === undefined ? null : now + budget.minutes * 60000;
  if (!Number.isSafeInteger(now) || (deadline !== null && !Number.isSafeInteger(deadline))) throw new Error('invalid deadline');
  return { workId, budget, start: now, deadline, attempts: [] };
}

// 個々のプロセスを回収するための監視期限。仕事全体の明示期限と旧台帳の期限は延ばさない。
export function roleWatchdog(work) {
  if ((work.deadline !== null && !Number.isSafeInteger(work.deadline)) ||
      (work.deadline === null && work.budget.minutes !== undefined)) throw new Error('invalid deadline');
  return { deadline:work.deadline, idleMs };
}
export function operationDeadline(work, now = Date.now()) {
  if (!Number.isSafeInteger(now)) throw new Error('invalid deadline');
  const { deadline, idleMs } = roleWatchdog(work);
  const guard = now + idleMs;
  return deadline === null ? guard : Math.min(guard, deadline);
}

// 再確認の根拠には対象と検証済みの実行環境を使う。試行 ID や時刻だけの違いは認めない。
export function reviewProgress(lab, targetId) {
  return sha256(JSON.stringify([targetId, lab.release, lab.cliSha256]));
}
const collides = (a,b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

export function reserve(work, { id, role, kind = 'initial', writes = [], checkout = 'shared', progress, targetId }, now = Date.now()) {
  if (now >= operationDeadline(work,now)) throw new Error('deadline reached');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || work.attempts.some(a => a.id === id)) throw new Error('attempt already used or invalid');
  if (!['parent','worker','explorer','harness-qa','harness-reviewer'].includes(role) ||
      !['initial','fix','infra-retry'].includes(kind)) throw new Error('unknown role or attempt kind');
  if (!['parent','worker'].includes(role) && writes.length) throw new Error('read-only role');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(checkout)) throw new Error('invalid checkout identity');
  const owners = writes.map(p => relativeName(p).toLowerCase());
  const active = work.attempts.filter(a => a.state === 'running');
  if (active.length >= work.budget.parallel) throw new Error('parallel limit reached');
  if (active.some(a => a.writes.some(w => owners.some(o => collides(w,o))))) throw new Error('overlapping ownership');
  if (owners.length && active.some(a => a.writes.length && a.checkout === checkout)) throw new Error('one writer per checkout');
  if (kind === 'initial' && work.attempts.some(a=>a.role === role && a.kind === kind)) throw new Error('initial attempt already used');
  const limitReached = (key, match) => work.budget[key] !== undefined &&
    work.attempts.filter(match).length >= work.budget[key];
  if (role === 'harness-reviewer' && limitReached('reviews',a=>a.role === role && a.kind !== 'infra-retry'))
    throw new Error('review limit reached');
  if (kind === 'fix' && ['worker','parent'].includes(role) &&
      limitReached('fixes',a=>a.kind === kind && ['worker','parent'].includes(a.role))) throw new Error('fix limit reached');
  if (kind === 'infra-retry' && limitReached('infraRetries',a=>a.kind === kind)) throw new Error('retry limit reached');
  if (kind === 'infra-retry') {
    const previous = work.attempts.findLast(a => a.role === role);
    if (!previous || !['failed','stopped'].includes(previous.state) ||
        typeof targetId !== 'string' || !/^[a-f0-9]{64}$/.test(targetId) || previous.targetId !== targetId)
      throw new Error('infra retry requires an unsuccessful attempt on the same target');
  }
  if (kind === 'fix' && role === 'harness-qa' &&
      limitReached('fixes',a=>a.role === role && a.kind === kind)) throw new Error('recheck limit reached');
  if ((kind !== 'initial' || progress !== undefined) &&
      (typeof progress !== 'string' || !/^[a-f0-9]{64}$/.test(progress) ||
       work.attempts.some(a=>a.role===role && a.progress===progress))) throw new Error('new progress evidence required');
  work.attempts.push({ id, role, kind, writes: owners, checkout, started: now, state: 'running', progress, targetId });
}
export function settle(work, id, state, now = Date.now()) {
  const a = work.attempts.find(a => a.id === id);
  if (!a || a.state !== 'running' || !['completed','failed','stopped'].includes(state)) throw new Error('unknown or settled attempt');
  a.state = work.deadline !== null && now > work.deadline ? 'stopped' : state; a.ended = now;
}

// Only the trusted parent has access to this directory; a stale lock requires an operator
// to establish that the previous process tree has stopped before recovery.
export function updateLedger(directory, change) {
  mkdirSync(directory,{ recursive: true });
  const lock = path.join(directory,'parent.lock'), file = path.join(directory,'work.json');
  const fd = openSync(lock,'wx');
  const next = file + '.' + randomUUID();
  try {
    const old = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : null;
    const updated = change(old);
    writeFileSync(next, JSON.stringify(updated,null,2),{flag:'wx',flush:true});
    renameSync(next,file);
    return updated;
  } finally { rmSync(next,{force:true}); closeSync(fd); rmSync(lock); }
}

export function finish({ work, targetId, tests, roles, requiredTests, outstanding = [] }) {
  const problems = [...outstanding];
  if (!/^[0-9a-f]{64}$/.test(targetId)) problems.push('対象未特定');
  if (!Array.isArray(requiredTests) || !requiredTests.length ||
      !requiredTests.every(n => {
        const t = tests?.filter(t=> t.name === n && t.targetId === targetId).at(-1);
        return t?.exit === 0 && t.count > 0 && t.source === 'process';
      }))
    problems.push('最新対象の必須テスト不足');
  if (work.attempts.some(a=>a.state === 'running')) problems.push('未回収の担当あり');
  const cause = new Set(), parents = new Set(), children = new Set();
  for (const name of ['harness-qa','harness-reviewer']) {
    const attempts = work.attempts.filter(a => a.role === name);
    const last = attempts.at(-1);
    const replies = roles?.filter(r => r.attemptId === last?.id);
    const r = replies?.[0];
    if (replies?.length !== 1 || !r?.verified || !r.readOk || !/^[a-f0-9]{64}$/.test(r.childResultHash) ||
        !last || last.state !== 'completed' ||
        r.workId !== work.workId || r.role !== name || r.targetId !== targetId || !r.childId || !r.parentId ||
        r.parentId === r.childId || children.has(r.childId) || parents.has(r.parentId) || parents.has(r.childId) || children.has(r.parentId)) {
      problems.push(name + ' の有効な独立証拠なし'); continue;
    }
    children.add(r.childId); parents.add(r.parentId);
    if (r.incomplete) problems.push(name + ' の必須項目未検証');
    for (const f of r.findings ?? []) if (f.severity === 'major') cause.add(f.location + ' / ' + f.condition);
  }
  for (const c of cause) problems.push('重大所見 ' + c);
  const unique = [...new Set(problems)];
  return { status: unique.length ? '未完了・判断待ち' : '技術完了・受け入れ待ち', problems: unique,
    resume: unique.length ? '原因・残件を確定し、修正や復旧を確認して必須証拠を取り直す' : null };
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
