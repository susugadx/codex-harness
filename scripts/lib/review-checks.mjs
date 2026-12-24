import { matchesEdits } from './edit-evidence.mjs';
import { checks, involved, currentDependencies, digest, latestTrials, ledgerRecord, validId,
  validTrialRole, validTrialState } from './work-trials.mjs';
import { hasText, reviewInventory, validRoleFinding } from './review-sources.mjs';
import { checkDispositions } from './review-decisions.mjs';

const invalidTrial = '担当記録が不正', running = '未回収の担当あり', stale = '未完了の担当または古い依存あり';
const wrongTrialCount = '最新の担当試行と応答の件数不一致';
const oldReply = '旧担当の応答を最新の検査として使用不可';
const noEvidence = role => role + ' の有効な独立証拠なし';
const unchecked = role => role + ' の必須項目未検証';
const completeReport = reply => reply.incomplete === false && Array.isArray(reply.findings);

// 最新の一回だけが終了判定の対象。部分記録で成否を特定できないときは
// null とし、正規の終了判定で合格に数えない。
function testResult(tests, targetId, name) {
  if (!Array.isArray(tests)) return null;
  const last = tests.findLast(t => t?.name === name && t.targetId === targetId);
  if (!last) return null;
  const validCount = Number.isSafeInteger(last.count) && last.count > 0;
  if (last.exit === 0 && validCount && last.source === 'process') return true;
  if ((Object.hasOwn(last, 'exit') && last.exit !== 0) ||
      (Object.hasOwn(last, 'count') && !validCount) ||
      (Object.hasOwn(last, 'source') && last.source !== 'process')) return false;
  return null;
}

function requiredTestsPassed({ targetId, tests, requiredTests }) {
  if (!Array.isArray(requiredTests) || !requiredTests.length || !Array.isArray(tests)) return false;
  // every は空きを飛ばすため、保存前も各位置を確認する。
  for (const name of requiredTests) {
    if (!hasText(name) || !testResult(tests, targetId, name)) return false;
  }
  return true;
}

// 元台帳に残る依存は部分取得でも同じ順序・完了条件で確かめる。
function reviewTrials(work, mode, targetId, problems) {
  const used = new Set();
  const ids = new Set();
  const keyed = [], unkeyed = [];
  for (const a of work.attempts) {
    const knownRole = validTrialRole(mode, a.role);
    if (!knownRole && mode === 'two-source') problems.push('2経路の仕事に対象外の検査担当あり');
    else if (!knownRole) problems.push(invalidTrial);
    const named = validId(a.task);
    if (knownRole && named) keyed.push(a);
    else unkeyed.push(a);
    if (!named || !validId(a.id) || !validId(a.agent) || ids.has(a.id) || !validTrialState(a.state))
      problems.push(invalidTrial);
    ids.add(a.id);
    if (a.state === 'running') problems.push(running);
    if (involved(a)) used.add(a.agent);
  }
  const latest = latestTrials(keyed);
  const ready = currentDependencies(keyed, latest, targetId);
  for (const a of latest.values()) if (!ready.has(a.id)) problems.push(stale);
  // 最新試行と判定できない検査も、帰属を確認できる応答と所見は残す。
  const checkAttempts = [...latest.values(), ...unkeyed].filter(a => checks.includes(a.role));
  return { checkAttempts, ready, used };
}

// 追加の分担検査で必須の全体検査を置き換えない。
function checkRequiredRoles(attempts, inventory, problems) {
  for (const name of checks) {
    const rows = attempts.filter(a => a.role === name);
    if (rows.some(a => a.task === name)) continue;
    problems.push(noEvidence(name));
    inventory?.missing(name, rows.length ? 'incomplete' : 'not-run');
  }
}

// 試行の一覧だけでは、届いたが台帳と照合できなかった応答が残らない。
// 先に全応答を分類し、最新試行の確認と旧応答の保全に同じ帰属判定を使う。
export function* roleReports(work, roles) {
  // 重複 ID の台帳は終了不可だが、役・担当・対象で帰属できる所見は残す。
  const attempts = Map.groupBy(work.attempts, a => a.id);
  for (const reply of Array.isArray(roles) ? roles : []) {
    const candidates = attempts.get(reply?.attemptId) ?? [];
    const matches = candidates.filter(a => checks.includes(a.role) &&
      reply?.verified === true && reply.readOk === true && reply.workId === work.workId &&
      reply.role === a.role && reply.targetId === a.targetId && reply.agent === a.agent);
    yield { reply, candidates, matches };
  }
}

function groupRoleReplies(work, roles, checkAttempts, inventory, problems, recorded) {
  const groups = new Map(checkAttempts.map(a => [a, { received: 0, matches: [] }]));
  for (const { reply, candidates, matches } of roleReports(work, roles)) {
    for (const a of candidates) if (groups.has(a)) groups.get(a).received++;
    if (!matches.length) {
      // 方式未記録の旧台帳は保存当時の集計結果を変えない。
      if (recorded) {
        for (const role of checks) {
          if (role === reply?.role || candidates.some(a => a.role === role)) inventory?.missing(role, 'unavailable');
        }
      }
      continue;
    }
    for (const a of matches) groups.get(a)?.matches.push(reply);
    // 旧形式では過去試行の別枠集計だけが先頭候補を参照していた。
    const earlier = recorded ? matches.find(a => !groups.has(a)) : candidates[0];
    if (inventory && matches.includes(earlier) && !groups.has(earlier)) {
      inventory.collect(earlier.role, reply);
      inventory.missing(earlier.role);
      problems.push(oldReply);
    }
  }
  return groups;
}

function checkRoleEvidence({ work, targetId, roles, findingDispositions },
  { checkAttempts, ready, used, inventory, independentAgents, findings, problems, recorded }) {
  const causes = new Set();
  // 作業を識別できない検査の担当は、別の役でも独立性を確認できない。
  const unnamed = new Set(checkAttempts.filter(a => !validId(a.task)).map(a => a.agent));
  checkRequiredRoles(checkAttempts, inventory, problems);
  if (inventory && (!Array.isArray(roles) || roles.length !== checkAttempts.length))
    problems.push(wrongTrialCount);
  const replies = groupRoleReplies(work, roles, checkAttempts, inventory, problems, recorded);
  for (const [last, { received, matches }] of replies) {
    const name = last.role;
    const r = matches[0];
    // 所見の帰属と、独立検査として採用できるかは別々に照合する。
    if (last.targetId !== targetId || received !== 1 || !r) {
      for (const reply of matches) inventory?.collect(name, reply);
      inventory?.missing(name, matches.length ? 'incomplete' : 'unavailable');
      problems.push(noEvidence(name)); continue;
    }
    let complete = completeReport(r);
    const uncertain = unnamed.has(r.agent);
    const independent = !uncertain && !used.has(r.agent);
    if (inventory) {
      if (!inventory.collect(name, r)) complete = false;
      if (!complete || !ready.has(last.id) || !independent) inventory.missing(name);
    } else if (Array.isArray(r.findings)) {
      for (const [index, f] of r.findings.entries()) {
        if (!validRoleFinding(f)) complete = false;
        else if (findingDispositions !== undefined) findings.set(last.id + ':' + (index + 1), f);
      }
    }
    // 旧形式は従来の予約順を保つ。作業名の欠落で順序が定まらない担当だけは
    // 独立性と切り離して帰属できた重大所見を残す。
    if (!inventory && findingDispositions === undefined && last.state === 'completed' && complete &&
        (independent || uncertain)) {
      for (const f of r.findings) if (f.severity === 'major') causes.add(JSON.stringify([f.location,f.condition]));
    }
    if (last.state !== 'completed' || !independent) {
      problems.push(noEvidence(name)); continue;
    }
    used.add(r.agent);
    if (!complete) {
      problems.push(unchecked(name)); continue;
    }
    if (ready.has(last.id)) independentAgents.set(last.id, r.agent);
  }
  if (causes.size) problems.push('重大所見 ' + causes.size + ' 件');
}

// 原文の受領と帰属を調べる。採否は親の記録に従い、終了の判断は finish だけが行う。
function collectReviews(input, context, problems) {
  const { targetId, roles } = input;
  const saved = input.work.attempts;
  const attempts = Array.isArray(saved) ? saved.filter(ledgerRecord) : [];
  if (!Array.isArray(saved) || attempts.length !== saved.length) problems.push(invalidTrial);
  const work = { ...input.work, attempts };
  const { checkAttempts, ready, used } = reviewTrials(work, context.mode, targetId, problems);
  const findings = new Map();
  const inventory = context.mode !== 'four-source' || Object.hasOwn(work, 'editBase') || Object.hasOwn(input, 'reviews')
    ? reviewInventory(work, context, targetId, input.reviews, findings, problems) : null;
  const independentAgents = new Map();
  if (context.mode === 'two-source') {
    if (roles !== undefined && (!Array.isArray(roles) || roles.length)) {
      problems.push('2経路の仕事に対象外の検査担当あり');
      for (const { reply, matches } of roleReports(work, roles)) {
        if (matches.length) inventory.collect(reply.role, reply);
      }
    }
  } else {
    checkRoleEvidence({ ...input, work }, { checkAttempts, ready, used, inventory, independentAgents, findings, problems,
      recorded: context.recorded });
  }
  inventory?.carryForward();
  return { inventory, findings, independentAgents };
}

export function assessEvidence(input, context) {
  const { work, targetId, outstanding = [], findingDispositions } = input;
  const problems = [...outstanding];
  if ((Object.hasOwn(work, 'editBase') || Object.hasOwn(input, 'edits')) && !matchesEdits(input))
    problems.push('編集予約と固定対象の照合不足');
  if (!context.valid) problems.push('仕事のレビュー方式が不正');
  if (!digest(targetId)) problems.push('対象未特定');
  if (!requiredTestsPassed(input)) problems.push('最新対象の必須テスト不足');
  const { inventory, findings, independentAgents } = collectReviews(input, context, problems);
  const findingSummary = !inventory && findingDispositions === undefined ? undefined :
    checkDispositions(findingDispositions, work.workId, targetId, findings, independentAgents, problems, inventory);
  return { problems: [...new Set(problems)], findingSummary };
}
