import { matchesEdits } from './edit-evidence.mjs';
import { checks, involved, currentDependencies, digest, latestTrials, ledgerRecord, list, validId,
  validTrialRole, validTrialState } from './work-trials.mjs';
import { hasText, reportFields, reviewInventory, validRoleFinding } from './review-sources.mjs';
import { checkDispositions } from './review-decisions.mjs';

import type { ReviewTrial, CheckRole, ReviewMode } from './work-trials.mjs';
import type { ReviewContext, ReviewWork, TrialFields, ReportFields, Finding } from './review-sources.mjs';
import type { LedgerFields } from './work.mjs';

export interface EvidenceInput {
  work: LedgerFields;
  targetId?: unknown; tests?: unknown; requiredTests?: unknown; roles?: unknown;
  findingDispositions?: unknown; edits?: unknown; reviews?: unknown;
  outstanding?: readonly string[];
}
type CheckAttempt = TrialFields & { role: CheckRole };
type Inventory = ReturnType<typeof reviewInventory>;
interface CheckContext {
  checkAttempts: CheckAttempt[];
  ready: ReadonlySet<unknown>; used: Set<unknown>; inventory: Inventory | null;
  independentAgents: Map<unknown, unknown>; findings: Map<string, Finding>;
  problems: string[]; recorded: boolean;
}
const isCheck = (a: TrialFields): a is CheckAttempt => checks.some(role => role === a.role);
const invalidTrial = '担当記録が不正', running = '未回収の担当あり', stale = '未完了の担当または古い依存あり';
const wrongTrialCount = '最新の担当試行と応答の件数不一致';
const oldReply = '旧担当の応答を最新の検査として使用不可';
const noEvidence = (role: CheckRole) => role + ' の有効な独立証拠なし';
const unchecked = (role: CheckRole) => role + ' の必須項目未検証';
interface TestFields {
  name?: unknown; targetId?: unknown; count?: unknown; exit?: unknown; source?: unknown;
}

// 最新の一回だけが終了判定の対象。部分記録で成否を特定できないときは
// null とし、正規の終了判定で合格に数えない。
function testResult(tests: unknown[], targetId: unknown, name: string) {
  const last = tests.findLast((row): row is TestFields => {
    if (row === null || typeof row !== 'object') return false;
    const t: TestFields = row;
    return t.name === name && t.targetId === targetId;
  });
  if (!last) return null;
  const validCount = typeof last.count === 'number' && Number.isSafeInteger(last.count) && last.count > 0;
  if (last.exit === 0 && validCount && last.source === 'process') return true;
  if ((Object.hasOwn(last, 'exit') && last.exit !== 0) ||
      (Object.hasOwn(last, 'count') && !validCount) ||
      (Object.hasOwn(last, 'source') && last.source !== 'process')) return false;
  return null;
}

function requiredTestsPassed({ targetId, tests, requiredTests }: EvidenceInput) {
  if (!list(requiredTests) || !requiredTests.length || !list(tests)) return false;
  if (new Set(requiredTests).size !== requiredTests.length) return false;
  // every は空きを飛ばすため、保存前も各位置を確認する。
  for (const name of requiredTests) {
    if (!hasText(name) || !testResult(tests, targetId, name)) return false;
  }
  return true;
}

// 同一行の参照を保つ。検証した二項目だけで最新試行を選ぶ。
function knownRole(row: TrialFields, mode: ReviewMode | null): row is TrialFields & { role: string } {
  return validTrialRole(mode, row.role);
}
function named(row: TrialFields): row is TrialFields & { task: string } {
  return validId(row.task);
}

// 元台帳に残る依存は部分取得でも同じ順序・完了条件で確かめる。
function reviewTrials(work: ReviewWork, mode: ReviewMode | null, targetId: unknown, problems: string[]) {
  const used = new Set<unknown>();
  const ids = new Set<unknown>();
  const keyed: ReviewTrial[] = [], unkeyed: TrialFields[] = [];
  for (const a of work.attempts) {
    const known = knownRole(a, mode);
    if (!known && mode === 'two-source') problems.push('2経路の仕事に対象外の検査担当あり');
    else if (!known) problems.push(invalidTrial);
    const hasName = named(a);
    if (known && hasName) keyed.push(a);
    else unkeyed.push(a);
    if (!hasName || !validId(a.id) || !validId(a.agent) || ids.has(a.id) || !validTrialState(a.state))
      problems.push(invalidTrial);
    ids.add(a.id);
    if (a.state === 'running') problems.push(running);
    if (involved(a)) used.add(a.agent);
  }
  const latest = latestTrials(keyed);
  const ready = currentDependencies(keyed, latest, targetId);
  for (const a of latest.values()) if (!ready.has(a.id)) problems.push(stale);
  // 最新試行と判定できない検査も、帰属を確認できる応答と所見は残す。
  const checkAttempts = [...latest.values(), ...unkeyed].filter(isCheck);
  return { checkAttempts, ready, used };
}

// 追加の分担検査で必須の全体検査を置き換えない。
function checkRequiredRoles(attempts: CheckAttempt[], inventory: Inventory | null, problems: string[]) {
  for (const name of checks) {
    const rows = attempts.filter(a => a.role === name);
    if (rows.some(a => a.task === name)) continue;
    problems.push(noEvidence(name));
    inventory?.missing(name, rows.length ? 'incomplete' : 'not-run');
  }
}

// 試行の一覧だけでは、届いたが台帳と照合できなかった応答が残らない。
// 先に全応答を分類し、最新試行の確認と旧応答の保全に同じ帰属判定を使う。
export function* roleReports(work: ReviewWork, roles: unknown) {
  // 重複 ID の台帳は終了不可だが、役・担当・対象で帰属できる所見は残す。
  const attempts = Map.groupBy(work.attempts, a => a.id);
  if (!list(roles)) return;
  for (const value of roles) {
    const reply = reportFields(value);
    const candidates = attempts.get(reply?.attemptId) ?? [];
    const matches = candidates.filter((a): a is CheckAttempt => isCheck(a) &&
      reply?.verified === true && reply.readOk === true && reply.workId === work.workId &&
      reply.role === a.role && reply.targetId === a.targetId && reply.agent === a.agent);
    yield { reply: value, candidates, matches };
  }
}

function groupRoleReplies(work: ReviewWork, roles: unknown, checkAttempts: CheckAttempt[],
  inventory: Inventory | null, problems: string[], recorded: boolean) {
  const groups = new Map<CheckAttempt, { received: number; matches: ReportFields[] }>(
    checkAttempts.map(a => [a, { received: 0, matches: [] }]));
  for (const { reply: value, candidates, matches } of roleReports(work, roles)) {
    const reply = reportFields(value);
    for (const a of candidates) {
      const group = isCheck(a) && groups.get(a);
      if (group) group.received++;
    }
    if (!matches.length || !reply) {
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
    if (inventory && earlier && isCheck(earlier) && matches.includes(earlier) && !groups.has(earlier)) {
      inventory.collect(earlier.role, reply);
      inventory.missing(earlier.role);
      problems.push(oldReply);
    }
  }
  return groups;
}

function checkRoleEvidence({ work, targetId, roles, findingDispositions }: EvidenceInput & { work: ReviewWork },
  { checkAttempts, ready, used, inventory, independentAgents, findings, problems, recorded }: CheckContext) {
  const causes = new Set<string>();
  // 作業を識別できない検査の担当は、別の役でも独立性を確認できない。
  const unnamed = new Set(checkAttempts.filter(a => !validId(a.task)).map(a => a.agent));
  checkRequiredRoles(checkAttempts, inventory, problems);
  if (inventory && (!list(roles) || roles.length !== checkAttempts.length))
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
    let complete = r.incomplete === false && list(r.findings);
    const uncertain = unnamed.has(r.agent);
    const independent = !uncertain && !used.has(r.agent);
    if (inventory) {
      if (!inventory.collect(name, r)) complete = false;
      if (!complete || !ready.has(last.id) || !independent) inventory.missing(name);
    } else if (list(r.findings)) {
      for (const [index, f] of r.findings.entries()) {
        if (!validRoleFinding(f)) complete = false;
        else if (findingDispositions !== undefined) findings.set(String(last.id) + ':' + (index + 1), f);
      }
    }
    // 旧形式は従来の予約順を保つ。作業名の欠落で順序が定まらない担当だけは
    // 独立性と切り離して帰属できた重大所見を残す。
    if (!inventory && findingDispositions === undefined && last.state === 'completed' && complete &&
        (independent || uncertain)) {
      if (list(r.findings)) for (const row of r.findings) {
        const f = reportFields(row);
        if (f?.severity === 'major') causes.add(JSON.stringify([f.location,f.condition]));
      }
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
function collectReviews(input: EvidenceInput, context: ReviewContext, problems: string[]) {
  const { targetId, roles } = input;
  const saved = input.work.attempts;
  const attempts: TrialFields[] = list(saved) ? saved.filter(ledgerRecord) : [];
  if (!list(saved) || attempts.length !== saved.length) problems.push(invalidTrial);
  const work = { ...input.work, attempts };
  const { checkAttempts, ready, used } = reviewTrials(work, context.mode, targetId, problems);
  const findings = new Map<string, Finding>();
  const inventory = context.mode !== 'four-source' || Object.hasOwn(work, 'editBase') || Object.hasOwn(input, 'reviews')
    ? reviewInventory(work, context, targetId, input.reviews, findings, problems) : null;
  const independentAgents = new Map<unknown, unknown>();
  if (context.mode === 'two-source') {
    if (roles !== undefined && (!list(roles) || roles.length)) {
      problems.push('2経路の仕事に対象外の検査担当あり');
      for (const { reply, matches } of roleReports(work, roles)) {
        const report = reportFields(reply);
        if (matches.length && report) inventory?.collect(matches[0].role, report);
      }
    }
  } else {
    checkRoleEvidence({ ...input, work }, { checkAttempts, ready, used, inventory, independentAgents, findings, problems,
      recorded: context.recorded });
  }
  inventory?.carryForward();
  return { inventory, findings, independentAgents };
}

export function assessEvidence(input: EvidenceInput, context: ReviewContext) {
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
