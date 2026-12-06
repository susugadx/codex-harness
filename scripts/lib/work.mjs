import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { relativeName } from './target.mjs';

const checks = ['harness-qa', 'harness-reviewer'];
const writers = ['parent', 'worker'];
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const collides = (a,b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

export function newWork(workId, limits = {}, now = Date.now()) {
  if (!validId(workId)) throw new Error('invalid work ID');
  const budget = { parallel: 2, ...limits };
  for (const [k,v] of Object.entries(budget))
    if (!['parallel','fixes','reviews','infraRetries','minutes'].includes(k) ||
        !Number.isSafeInteger(v) || v < (['parallel','reviews','minutes'].includes(k) ? 1 : 0))
      throw new Error('invalid budget');
  const deadline = budget.minutes === undefined ? null : now + budget.minutes * 60000;
  if (!Number.isSafeInteger(now) || (deadline !== null && !Number.isSafeInteger(deadline))) throw new Error('invalid deadline');
  return { workId, budget, start: now, deadline, attempts: [] };
}

// agent は親が実際の担当に割り当てる一貫した識別子。OS の隔離や本人性の証明は行わない。
// 予約順に辿る。最新の完了済み試行でも、その入力が更新されていれば無効。
function currentDependencies(attempts, replacing) {
  const latest = new Map(attempts.map(a => [a.role + '/' + a.task, a]));
  if (replacing) latest.delete(replacing);
  const ready = new Set();
  for (const a of attempts) {
    if (latest.get(a.role + '/' + a.task) === a && a.state === 'completed' &&
        a.dependsOn.every(id => ready.has(id))) ready.add(a.id);
  }
  return ready;
}

export function reserve(work, {
  id, role, agent, task = role, kind = 'initial', writes = [], checkout = 'shared', dependsOn = [], progress, targetId
}, now = Date.now()) {
  const { attempts, budget, deadline } = work;
  if (!Number.isSafeInteger(now) || now < work.start || (deadline !== null && now >= deadline)) throw new Error('deadline reached');
  if (!validId(id) || attempts.some(a => a.id === id)) throw new Error('attempt already used or invalid');
  if (!validId(agent) || !validId(task) || !validId(checkout) ||
      ![...writers,'explorer',...checks].includes(role) || !['initial','fix','infra-retry'].includes(kind))
    throw new Error('unknown role or attempt');
  if (!Array.isArray(writes) || (!writers.includes(role) && writes.length)) throw new Error('read-only role');
  if (checks.includes(role) && (task !== role || !digest(targetId))) throw new Error('review target required');
  const ready = currentDependencies(attempts, role + '/' + task);
  if (!Array.isArray(dependsOn) || !dependsOn.every(dep => ready.has(dep)))
    throw new Error('dependency not completed');
  const owners = writes.map(p => relativeName(p).toLowerCase());
  const active = attempts.filter(a => a.state === 'running');
  if (active.length >= budget.parallel) throw new Error('parallel limit reached');
  if (active.some(a => a.writes.some(w => owners.some(o => collides(w,o))))) throw new Error('overlapping ownership');
  if (owners.length && active.some(a => a.writes.length && a.checkout === checkout.toLowerCase()))
    throw new Error('one writer per checkout');
  const sameTask = attempts.filter(a => a.role === role && a.task === task);
  if (sameTask.some(a => a.state === 'running')) throw new Error('task already running');
  if (kind === 'initial' && sameTask.length) throw new Error('initial attempt already used');
  const limitReached = (key, match) => budget[key] !== undefined && attempts.filter(match).length >= budget[key];
  if (role === 'harness-reviewer' && kind !== 'infra-retry' &&
      limitReached('reviews',a=>a.role === role && a.kind !== 'infra-retry')) throw new Error('review limit reached');
  if (kind === 'fix' && writers.includes(role) &&
      limitReached('fixes',a=>a.kind === kind && writers.includes(a.role))) throw new Error('fix limit reached');
  if (kind === 'infra-retry' && limitReached('infraRetries',a=>a.kind === kind)) throw new Error('retry limit reached');
  if (kind === 'infra-retry') {
    const previous = sameTask.at(-1);
    if (!previous || !['failed','stopped'].includes(previous.state) || previous.targetId !== targetId)
      throw new Error('infra retry requires an unsuccessful attempt on the same target');
  }
  if (kind === 'fix' && role === 'harness-qa' &&
      limitReached('fixes',a=>a.role === role && a.kind === kind)) throw new Error('recheck limit reached');
  if ((kind !== 'initial' || progress !== undefined) && (!digest(progress) || sameTask.some(a=>a.progress===progress)))
    throw new Error('new progress evidence required');
  attempts.push({ id, role, agent, task, kind, writes: owners, checkout: checkout.toLowerCase(),
    dependsOn: [...dependsOn], started: now, state: 'running', progress, targetId });
}

export function settle(work, id, state, now = Date.now()) {
  const a = work.attempts.find(a => a.id === id);
  if (!a || a.state !== 'running' || !['completed','failed','stopped'].includes(state) ||
      !Number.isSafeInteger(now) || now < a.started) throw new Error('unknown or settled attempt');
  a.state = work.deadline !== null && now > work.deadline ? 'stopped' : state;
  a.ended = now;
}

// 親が管理する専用ディレクトリ。古いロックは先行処理の終了を確認してから手動で回収する。
export function updateLedger(directory, change) {
  mkdirSync(directory,{ recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('expected ledger directory');
  const lock = path.join(directory,'parent.lock'), file = path.join(directory,'work.json');
  const fd = openSync(lock,'wx');
  const next = file + '.' + randomUUID();
  try {
    const stat = lstatSync(file,{throwIfNoEntry:false});
    if (stat && !stat.isFile()) throw new Error('expected ledger file');
    const old = stat ? JSON.parse(readFileSync(file,'utf8')) : null;
    const updated = change(old);
    writeFileSync(next, JSON.stringify(updated,null,2),{flag:'wx',flush:true,mode:0o600});
    renameSync(next,file);
    return updated;
  } finally { rmSync(next,{force:true}); closeSync(fd); rmSync(lock); }
}

export function finish({ work, targetId, tests, roles, requiredTests, outstanding = [] }) {
  const problems = [...outstanding];
  if (!digest(targetId)) problems.push('対象未特定');
  if (!Array.isArray(requiredTests) || !requiredTests.length || !Array.isArray(tests) ||
      !requiredTests.every(n => {
        const t = tests.findLast(t=> t?.name === n && t.targetId === targetId);
        return typeof n === 'string' && n.trim() && t?.exit === 0 && Number.isSafeInteger(t.count) &&
          t.count > 0 && t.source === 'process';
      })) problems.push('最新対象の必須テスト不足');
  const latest = new Map();
  const used = new Set();
  const ids = new Set();
  for (const a of work.attempts) {
    if (!validId(a.id) || !validId(a.agent) || ids.has(a.id)) problems.push('担当記録が不正');
    ids.add(a.id);
    if (a.state === 'running') problems.push('未回収の担当あり');
    if (writers.includes(a.role)) used.add(a.agent);
    latest.set(a.role + '/' + a.task, a);
  }
  const ready = currentDependencies(work.attempts);
  for (const a of latest.values()) if (!ready.has(a.id)) problems.push('未完了の担当または古い依存あり');
  const causes = new Set();
  for (const name of checks) {
    const last = latest.get(name + '/' + name);
    const replies = Array.isArray(roles) ? roles.filter(r => r?.attemptId === last?.id) : [];
    const r = replies[0];
    if (!last || last.state !== 'completed' || last.targetId !== targetId || replies.length !== 1 ||
        r?.verified !== true || r.readOk !== true || r.workId !== work.workId ||
        r.role !== name || r.targetId !== targetId || r.agent !== last.agent || used.has(r.agent)) {
      problems.push(name + ' の有効な独立証拠なし'); continue;
    }
    used.add(r.agent);
    if (r.incomplete !== false || !Array.isArray(r.findings) ||
        r.findings.some(f => !['major','minor'].includes(f?.severity) ||
          ![f.location,f.condition].every(v => typeof v === 'string' && v.trim()))) {
      problems.push(name + ' の必須項目未検証'); continue;
    }
    for (const f of r.findings) if (f.severity === 'major') causes.add(JSON.stringify([f.location,f.condition]));
  }
  if (causes.size) problems.push('重大所見 ' + causes.size + ' 件');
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
