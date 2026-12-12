import { closeSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { localPath, relativeName, unlinkedPath, worktreeIdentity } from './target.mjs';

const checks = ['harness-qa', 'harness-reviewer'];
const writers = ['parent', 'worker'];
export const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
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
function currentDependencies(attempts, latest, target) {
  const ready = new Set();
  for (const a of attempts) {
    // 別対象の検査を依存元から外し、それを経由する試行も有効にしない。
    if (target && checks.includes(a.role) && a.targetId !== target) continue;
    if (latest.get(a.role + '/' + a.task) === a && a.state === 'completed' &&
        a.dependsOn.every(id => ready.has(id))) ready.add(a.id);
  }
  return ready;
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
    if (review && !latest.has('harness-reviewer/harness-reviewer')) needed++;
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
  const latest = new Map(attempts.map(a => [a.role + '/' + a.task, a]));
  if (target) return missingChecks(attempts, budget, latest, target);
  const targets = new Set([...latest.values()].filter(a => checks.includes(a.role)).map(a => a.targetId));
  let minimum = Infinity;
  for (const id of targets) {
    minimum = Math.min(minimum, missingChecks(attempts, budget, latest, id));
    if (!minimum) break;
  }
  return targets.size ? minimum : missingChecks(attempts, budget, latest);
}

export function reserve(work, {
  id, role, agent, task = role, kind = 'initial', writes = [], checkout = 'shared', dependsOn = [], progress, targetId,
  artifactWorktree
}, now = Date.now()) {
  const { attempts, budget, deadline } = work;
  if (!Number.isSafeInteger(now) || now < work.start || (deadline !== null && now >= deadline)) throw new Error('deadline reached');
  if (!validId(id) || attempts.some(a => a.id === id)) throw new Error('attempt already used or invalid');
  if (!validId(agent) || !validId(task) || !validId(checkout) ||
      ![...writers,'explorer',...checks].includes(role) || !['initial','fix','infra-retry'].includes(kind))
    throw new Error('unknown role or attempt');
  if (!Array.isArray(writes) || (!writers.includes(role) && writes.length)) throw new Error('read-only role');
  if (checks.includes(role) && !digest(targetId)) throw new Error('review target required');
  const latest = new Map(attempts.map(a => [a.role + '/' + a.task, a]));
  latest.delete(role + '/' + task);
  const target = checks.includes(role) ? targetId : undefined;
  const ready = currentDependencies(attempts, latest, target);
  if (!Array.isArray(dependsOn) || !dependsOn.every(dep => ready.has(dep)))
    throw new Error('dependency not completed');
  const inherited = target ?? inputTarget(attempts, dependsOn);
  if (inherited === null) throw new Error('dependency target mismatch');
  const owners = writes.map(p => relativeName(p).toLowerCase());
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
    dependsOn: [...dependsOn], started: now, state: 'running', progress, targetId };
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
  if (!a || a.state !== 'running' || !['completed','failed','stopped'].includes(state) ||
      !Number.isSafeInteger(now) || now < a.started) throw new Error('unknown or settled attempt');
  a.state = work.deadline !== null && now > work.deadline ? 'stopped' : state;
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
  if (work === null) throw new Error('invalid ledger');
  return work;
}

// 親が管理する専用ディレクトリ。古いロックは先行処理の終了を確認してから手動で回収する。
export function updateLedger(directory, change) {
  directory = resolveLedgerDirectory(directory, { create: true });
  const lock = path.join(directory,'parent.lock'), file = path.join(directory,'work.json');
  const fd = openSync(lock,'wx');
  const next = file + '.' + randomUUID();
  try {
    const updated = change(readLedger(directory));
    writeFileSync(next, JSON.stringify(updated,null,2),{flag:'wx',flush:true,mode:0o600});
    renameSync(next,file);
    return updated;
  } finally { rmSync(next,{force:true}); closeSync(fd); rmSync(lock); }
}

const hasText = value => typeof value === 'string' && value.trim().length > 0;

function findingKey(ref, workId, targetId) {
  if (ref?.workId === workId && ref.targetId === targetId && validId(ref?.attemptId) &&
      Number.isSafeInteger(ref.number) && ref.number > 0) return ref.attemptId + ':' + ref.number;
}

const sources = [...checks, 'local-review', 'cloud-review'];
const commitId = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const externalSeverity = value => ['major','minor','P0','P1','P2','P3'].includes(value);
const rawReference = value => hasText(value) && value === value.trim();

// 同じ位置でも転記が矛盾する間は両方を保持し、原文との照合を待つ。
function reviewKey(ref) {
  return JSON.stringify([ref.source, ref.targetId, ref.attemptId, ref.head, ref.rawRef, ref.number,
    ref.severity, ref.cause, ref.location, ref.condition]);
}

function originalPosition(ref) {
  return JSON.stringify([ref?.rawRef, ref?.number]);
}

// ローカルの検証 ID だけが変わっても同じコミット上の Cloud 所見は直らない。
function changedSinceFinding(ref, targetId, head) {
  return ref.targetId !== targetId && (ref.source !== 'cloud-review' || ref.head !== head);
}

function sameFixTarget(a, b, targetId, head) {
  return changedSinceFinding(a, targetId, head) && a.targetId === b.targetId &&
    (!a.head || !b.head || a.head === b.head);
}

function validPrevious(ref, work) {
  if (!sources.includes(ref?.source) || ref.workId !== work.workId || !digest(ref.targetId) ||
      !rawReference(ref.rawRef) ||
      !Number.isSafeInteger(ref.number) || ref.number < 1) return false;
  if (checks.includes(ref.source)) {
    return ref.head === undefined && ['major', 'minor'].includes(ref.severity) &&
      work.attempts.some(a => a.id === ref.attemptId && a.role === ref.source && a.targetId === ref.targetId);
  }
  return ref.attemptId === undefined && externalSeverity(ref.severity) &&
    (ref.source === 'cloud-review' ? commitId(ref.head) : ref.head === undefined);
}

// 検査の成否と読み取れた原所見は別に扱う。複数 task の一つでも不足なら件数は未確定。
function reviewInventory(work, targetId, reviews, findings, problems) {
  const { head, mapping, local, cloud, ci, previous } = reviews ?? {};
  const bySource = Object.fromEntries(sources.map(name => [name, 0]));
  const originals = new Map();
  const carried = new Set();
  const prior = new Map();
  function missing(name) {
    bySource[name] = null;
  }
  function collect(name, reply) {
    const rawRef = reply?.rawRef;
    if (!rawReference(rawRef) || !Array.isArray(reply.findings)) {
      problems.push(name + ' の原文参照または所見一覧なし');
      missing(name);
      return false;
    }
    const owner = originals.get(rawRef);
    if (owner) {
      problems.push(name + ' の原文参照が重複');
      missing(owner);
      missing(name);
    } else originals.set(rawRef, name);
    let complete = reply.count === reply.findings.length;
    for (const [index, f] of reply.findings.entries()) {
      const role = checks.includes(name);
      if (!(role ? ['major', 'minor'].includes(f?.severity) : externalSeverity(f?.severity))) {
        complete = false;
        continue;
      }
      const ref = { source:name, workId:work.workId, targetId:reply.targetId, rawRef, number:index+1,
        severity:f.severity, cause:hasText(f.cause) ? f.cause : null };
      if (role) {
        ref.attemptId = reply.attemptId;
        ref.location = hasText(f.location) ? f.location : null;
        ref.condition = hasText(f.condition) ? f.condition : null;
      }
      if (!ref.cause || (role && !validRoleFinding(ref))) complete = false;
      if (name === 'cloud-review') ref.head = reply.head;
      findings.set(reviewKey(ref), ref);
    }
    if (!complete) {
      problems.push(name + ' の所見件数不一致または必須項目不足');
      missing(name);
    } else if (bySource[name] !== null) bySource[name] += reply.count;
    return complete;
  }
  function external(name, report, current, complete) {
    const attributable = report?.verified === true && report.readOk === true &&
      report.workId === work.workId && digest(report.targetId) &&
      (name !== 'cloud-review' || commitId(report.head));
    if (attributable) collect(name, report);
    if (!attributable || !current || report.targetId !== targetId) {
      problems.push(name + ' の最新対象の証拠なし');
      missing(name);
      return;
    }
    if (report.complete !== true || !complete) {
      problems.push(name + ' の検査未完了または実行条件不足');
      missing(name);
    }
  }
  function carryForward() {
    if (!Array.isArray(previous)) {
      problems.push('過去の未解決所見一覧なし');
      return;
    }
    const seen = new Set();
    for (const ref of previous) {
      if (!validPrevious(ref, work)) {
        problems.push('過去の所見参照が不正');
        continue;
      }
      if (!hasText(ref.cause) || (checks.includes(ref.source) && !validRoleFinding(ref))) {
        problems.push('持ち越した所見の転記不足');
      }
      // 同じ Cloud 原文を同じ HEAD で照合した場合だけ、現行の検証 ID で処置を取り直す。
      const current = ref.source === 'cloud-review' && ref.head === head && digest(targetId) &&
        cloud?.targetId === targetId && cloud.rawRef === ref.rawRef ? { ...ref, targetId } : ref;
      const key = reviewKey(current);
      const owner = originals.get(ref.rawRef);
      const origin = JSON.stringify([ref.source, ref.head ?? ref.targetId, ref.attemptId]);
      const previousOrigin = prior.get(ref.rawRef);
      const same = isDeepStrictEqual(current, findings.get(key));
      const position = originalPosition(ref);
      if (seen.has(position) || (owner && !same) || (previousOrigin && previousOrigin !== origin)) {
        problems.push('過去の所見参照が重複または原文と不一致');
        if (owner) missing(owner);
      }
      prior.set(ref.rawRef, origin);
      if (!same) {
        findings.set(reviewKey(ref), ref);
        carried.add(reviewKey(ref));
      }
      seen.add(position);
    }
  }
  if (!validId(work.workId) || !commitId(head) || mapping?.head !== head ||
      mapping.targetId !== targetId || !hasText(mapping.evidence)) problems.push('検証対象と最新 HEAD の対応不足');
  if (!commitId(head) || ci?.head !== head || ci.passed !== true || !hasText(ci.evidence))
    problems.push('最新 HEAD の必須 CI 未確認');
  external('local-review', local, true, local?.model === 'gpt-6.2-sol' && local.effort === 'high' &&
    local.fullInput === true && local.exit === 0);
  external('cloud-review', cloud, commitId(head) && cloud?.head === head,
    cloud?.thorough === true && hasText(cloud.settingRef));
  return { head, bySource, collect, missing, carryForward, carried,
    isOriginal: ref => originals.has(ref) || prior.has(ref) };
}

// 再確認する原文と、判断が相互に関係する重複を一緒に残す。
// 位置の一致は保存だけに使う。処置には参照全体の一致と直接の重複先が必要。
function carryRelated(items) {
  const links = new Map();
  const keep = new Set();
  function connect(a, b) {
    if (!links.has(a)) links.set(a, []);
    links.get(a).push(b);
  }
  for (const item of items) {
    const key = originalPosition(item.finding);
    if (!item.resolved || item.action === 'accept') keep.add(key);
    if (item.action === 'duplicate' && item.duplicateOf) {
      const other = originalPosition(item.duplicateOf);
      connect(key, other);
      connect(other, key);
    }
  }
  // Set の走査中に追加した位置も一度だけたどる。
  for (const key of keep) for (const other of links.get(key) ?? []) keep.add(other);
  return items.filter(item => keep.has(originalPosition(item.finding))).map(item => item.finding);
}

function checkDispositions(dispositions, workId, targetId, findings, independentAgents, problems, inventory) {
  const summary = { total: findings.size, nonBlocking: 0, deferred: 0, accepted: 0 };
  if (!Array.isArray(dispositions)) {
    problems.push('所見の処置一覧が不正');
    if (!inventory) return summary;
    dispositions = [];
  }
  function label(key) {
    if (!inventory) return key;
    const { source, rawRef, number } = findings.get(key);
    return source + ' ' + rawRef + ' #' + number;
  }
  function keyFor(ref) {
    if (!inventory) return findingKey(ref, workId, targetId);
    if (!ref) return;
    const key = reviewKey(ref);
    if (isDeepStrictEqual(findings.get(key), ref)) return key;
  }
  const records = new Map();
  for (const d of dispositions) {
    const key = keyFor(d?.finding);
    if (!findings.has(key)) {
      problems.push('処置に別対象または不明な所見の参照あり');
      continue;
    }
    if (records.has(key)) {
      problems.push('所見 ' + label(key) + ' の処置が重複');
      records.set(key, null);
    } else {
      records.set(key, d);
    }
  }

  // 原文・対象・検査・処置一覧の整合性が揃った時点を境にする。
  // 個別判断の不足は他の所見の処置を無効にしない。
  const canResolve = !inventory || problems.length === 0;
  const valid = new Map();
  for (const [key, { severity }] of findings) {
    if (!records.has(key)) {
      problems.push('所見 ' + label(key) + ' の処置なし');
      continue;
    }
    const d = records.get(key);
    if (!d || !canResolve) continue;
    const olderTarget = inventory?.carried.has(key) && d.finding.targetId !== targetId;
    const olderHead = inventory?.carried.has(key) && d.finding.source === 'cloud-review' &&
      d.finding.head !== inventory.head;
    // 必須かどうかと、提出された証拠が正しいかどうかは別に照合する。
    const checkTarget = olderTarget || olderHead || Object.hasOwn(d, 'verifiedTargetId');
    const checkHead = olderHead || Object.hasOwn(d, 'verifiedHead');
    if (inventory && ((checkTarget && d.verifiedTargetId !== targetId) ||
        (checkHead && d.verifiedHead !== inventory.head))) {
      problems.push('所見 ' + label(key) + ' の最新対象での再検証なし');
      continue;
    }
    const fixed = inventory?.carried.has(key) && changedSinceFinding(d.finding, targetId, inventory.head) &&
      d.action === 'fix' && d.status === 'fixed';
    const nonBlocking = d.status === 'non-blocking' && ['refute', 'duplicate', 'defer', 'accept'].includes(d.action);
    if ((!fixed && !nonBlocking) ||
        ![d.requirement, d.condition, d.impact, d.evidence, d.decidedBy].every(hasText) ||
        (d.action === 'accept' && !hasText(d.remainingImpact))) {
      problems.push('所見 ' + label(key) + ' の非ブロッカー判断または根拠が不足');
      continue;
    }
    const { confirmation: c, ...decision } = d;
    if ((!fixed && ['major', 'P0', 'P1', 'P2'].includes(severity)) || d.action === 'accept' || c !== undefined) {
      if (c?.confirmed !== true || !isDeepStrictEqual(c.decision, decision) ||
          !independentAgents.has(c.attemptId) || independentAgents.get(c.attemptId) !== c.agent ||
          c.agent === d.decidedBy.trim() || !hasText(c.evidence) ||
          inventory?.isOriginal(c.evidence.trim())) {
        problems.push('所見 ' + label(key) + ' の有効な独立確認なし');
        continue;
      }
    }
    valid.set(key, d);
  }

  const resolved = new Set();
  for (const [key, d] of valid) {
    if (d.action === 'duplicate') {
      // 非重複の有効な処置に直接結ぶ。連鎖や循環は採用しない。
      const original = valid.get(keyFor(d.duplicateOf));
      // 旧版の修正を理由に、新版での再発を解決済みにしない。
      if (!original || original.action === 'duplicate' || (inventory &&
          (original.finding.cause !== d.finding.cause ||
           (original.action === 'fix' && !sameFixTarget(d.finding, original.finding, targetId, inventory.head))))) {
        problems.push('所見 ' + label(key) + ' の重複先に有効な処置なし');
        continue;
      }
      if (d.confirmation) {
        const { confirmation, ...originalDecision } = original;
        if (!isDeepStrictEqual(d.confirmation.originalDecision, originalDecision)) {
          problems.push('所見 ' + label(key) + ' の重複先の処置に独立確認なし');
          continue;
        }
      }
    }
    resolved.add(key);
    if (d.action !== 'fix') summary.nonBlocking++;
    if (d.action === 'defer') summary.deferred++;
    if (d.action === 'accept') summary.accepted++;
  }
  if (!inventory) return summary;
  const items = Array.from(findings, ([key, finding]) => {
    const d = records.get(key);
    return { finding, carried:inventory.carried.has(key), resolved:resolved.has(key),
      status:d?.status ?? null, action:d?.action ?? null, decidedBy:d?.decidedBy ?? null,
      ...(d?.action === 'accept' && { remainingImpact:d.remainingImpact }),
      ...(d?.action === 'duplicate' && { duplicateOf:d.duplicateOf }) };
  });
  const pending = items.filter(item => !item.resolved);
  return { ...summary, head:inventory.head, bySource:inventory.bySource, items,
    fixed:resolved.size - summary.nonBlocking,
    unresolved:pending.map(item => item.finding),
    carryForward:carryRelated(items),
    outcome:problems.length ? 'blocked' : items.length ? 'justified' : 'zero' };
}

function validRoleFinding(f) {
  return ['major','minor'].includes(f?.severity) && [f.location,f.condition].every(hasText);
}

export function finish(input) {
  const { work, targetId, tests, roles, requiredTests, outstanding = [], findingDispositions } = input;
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
  const ready = currentDependencies(work.attempts, latest, targetId);
  for (const a of latest.values()) if (!ready.has(a.id)) problems.push('未完了の担当または古い依存あり');
  const causes = new Set();
  const findings = new Map();
  const inventory = Object.hasOwn(input, 'reviews')
    ? reviewInventory(work, targetId, input.reviews, findings, problems) : null;
  const independentAgents = new Map();
  for (const name of checks) {
    // 追加の分担検査で必須の全体検査を置き換えない。
    if (!latest.has(name + '/' + name)) {
      problems.push(name + ' の有効な独立証拠なし');
      inventory?.missing(name);
    }
  }
  const checkAttempts = [...latest.values()].filter(a => checks.includes(a.role));
  if (inventory && (!Array.isArray(roles) || roles.length !== checkAttempts.length))
    problems.push('最新の担当試行と応答の件数不一致');
  const matches = (reply, attempt) => reply?.verified === true && reply.readOk === true &&
    reply.workId === work.workId && reply.role === attempt.role && reply.targetId === attempt.targetId &&
    reply.agent === attempt.agent;
  if (inventory && Array.isArray(roles)) {
    for (const reply of roles) {
      const attempt = work.attempts.find(a => a.id === reply?.attemptId);
      if (attempt && checks.includes(attempt.role) && !checkAttempts.includes(attempt) && matches(reply, attempt)) {
        inventory.collect(attempt.role, reply);
        inventory.missing(attempt.role);
        problems.push('旧担当の応答を最新の検査として使用不可');
      }
    }
  }
  for (const last of checkAttempts) {
    const name = last.role;
    const replies = Array.isArray(roles) ? roles.filter(r => r?.attemptId === last.id) : [];
    const r = replies[0];
    // 所見の帰属と、独立検査として採用できるかは別々に照合する。
    if (last.targetId !== targetId || replies.length !== 1 || !matches(r, last)) {
      if (inventory) for (const reply of replies.filter(reply => matches(reply, last))) inventory.collect(name, reply);
      inventory?.missing(name);
      problems.push(name + ' の有効な独立証拠なし'); continue;
    }
    let complete = r.incomplete === false && Array.isArray(r.findings);
    if (inventory) {
      if (!inventory.collect(name, r)) complete = false;
      if (!complete || !ready.has(last.id) || used.has(r.agent)) inventory.missing(name);
    } else if (Array.isArray(r.findings)) {
      for (const [index, f] of r.findings.entries()) {
        if (!validRoleFinding(f)) complete = false;
        else if (findingDispositions !== undefined) findings.set(last.id + ':' + (index + 1), f);
      }
    }
    if (last.state !== 'completed' || used.has(r.agent)) {
      problems.push(name + ' の有効な独立証拠なし'); continue;
    }
    used.add(r.agent);
    if (!complete) {
      problems.push(name + ' の必須項目未検証'); continue;
    }
    if (!inventory && findingDispositions === undefined) {
      for (const f of r.findings) if (f.severity === 'major') causes.add(JSON.stringify([f.location,f.condition]));
    } else if (ready.has(last.id)) independentAgents.set(last.id, r.agent);
  }
  if (causes.size) problems.push('重大所見 ' + causes.size + ' 件');
  inventory?.carryForward();
  const findingSummary = !inventory && findingDispositions === undefined ? undefined :
    checkDispositions(findingDispositions, work.workId, targetId, findings, independentAgents, problems, inventory);
  const unique = [...new Set(problems)];
  return { status: unique.length ? '未完了・判断待ち' : '技術完了・受け入れ待ち', problems: unique,
    resume: unique.length ? '原因・残件を確定し、修正や復旧を確認して必須証拠を取り直す' : null,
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
