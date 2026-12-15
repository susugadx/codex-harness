import { isDeepStrictEqual } from 'node:util';
import { roleReports } from './review-checks.mjs';
import { attributableFinding, attributableReview, rawReference, reportOrigin } from './review-sources.mjs';
import { sha256 } from './target.mjs';
import { reviewModeOf, sameReviewMode } from './work.mjs';

const sources = ['harness-qa', 'harness-reviewer', 'local-review', 'cloud-review'];
const actions = ['fix', 'refute', 'defer', 'accept', 'duplicate'];
const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const tally = keys => Object.fromEntries(keys.map(key => [key, 0]));
const check = ok => { if (!ok) throw new Error('conflicting review evidence'); };

// 旧 finish は外部所見を含まない。原文位置のない数値を履歴に足さない。
function legacy(record, summary, targetId) {
  const { localFindingCount: local, localDecisions } = record;
  check((summary == null || count(summary.total)) && (local == null || count(local)));
  const observed = { roles: summary?.total ?? null, local: local ?? null, localActions: null };
  if (localDecisions != null) {
    check(Array.isArray(localDecisions) && (local == null || localDecisions.length <= local) && digest(targetId));
    const numbers = new Set();
    const totals = tally(actions);
    for (const d of localDecisions) {
      check(d.targetId === targetId && d.confirmed === true && d.status === 'non-blocking' &&
        actions.slice(1).includes(d.action) && count(d.number) && d.number > 0 && (local == null || d.number <= local) &&
        !numbers.has(d.number) && d.turn && d.turn === localDecisions[0].turn);
      numbers.add(d.number);
      totals[d.action]++;
    }
    if (local === 0 || localDecisions.length) observed.localActions = totals;
    if (local != null && localDecisions.length < local) observed.localUnconfirmed = local - localDecisions.length;
  }
  return { format: 'legacy', target: sha256(JSON.stringify([targetId])), latest: null, carried: null, observed };
}

const savedInput = record => record?.input ?? record;
const savedSummary = record => (record?.result ?? record?.decision ?? record)?.findingSummary;

// 部分取得した仕事 ID だけの参照には台帳の情報がない。方式の欄を削った元台帳は参照と区別する。
function refersToWork(ledger, work) {
  if (work == null) return true;
  if (work.workId !== ledger.workId) return false;
  const idOnly = Object.hasOwn(work, 'workId') && Object.getOwnPropertyNames(work).length === 1;
  return idOnly ? reviewModeOf(work) !== null : sameReviewMode(ledger, work);
}

function checkReviewModes(ledger, records) {
  // 未対応の方式を4経路の内訳として集計しない。
  const mode = reviewModeOf(ledger);
  check(Array.isArray(records) && (mode === 'four-source' || mode === 'two-source' && records.length === 0));
  for (const record of records) {
    const input = savedInput(record);
    const summary = savedSummary(record);
    check((record?.workId == null || record.workId === ledger.workId) &&
      (input?.workId == null || input.workId === ledger.workId) && refersToWork(ledger, input?.work));
    if (summary != null && Object.hasOwn(summary, 'reviewMode')) check(sameReviewMode(ledger, summary));
  }
}

// 旧集計を再判定しない。同じ回で一つの原文を別の経路・試行の証拠にできない。
function checkOrigins(copies, original) {
  if (!copies.some(row => ['zero', 'justified'].includes(row.summary?.outcome))) return;
  const owners = new Map();
  function claim(source, report) {
    if (!rawReference(report.rawRef)) return;
    const owner = reportOrigin(source, report);
    check(!owners.has(report.rawRef) || owners.get(report.rawRef) === owner);
    owners.set(report.rawRef, owner);
  }
  for (const { input, summary } of copies) {
    for (const [source, report] of [['local-review', input?.reviews?.local], ['cloud-review', input?.reviews?.cloud]]) {
      if (attributableReview(source, report, original.workId)) claim(source, report);
    }
    for (const { reply, matches } of roleReports(original, input?.roles)) {
      if (matches.length && reply.agent && digest(reply.targetId)) claim(reply.role, reply);
    }
    const previous = input?.reviews?.previous;
    if (Array.isArray(previous)) for (const finding of previous) {
      if (attributableFinding(finding, original, 'four-source')) claim(finding.source, finding);
    }
    for (const { finding } of summary?.items ?? []) claim(finding.source, finding);
  }
}

// 親が保存した finish の写しを検査順で渡す。採否を再判定せず、原文の同じ位置を一度だけ数える。
export function reviewObservation(work, ledger, records, versions = []) {
  checkReviewModes(ledger, records);
  const { workId } = ledger;
  const attempts = new Map(ledger.attempts.map(a => [a.id, a]));
  const history = new Map();
  const issues = new Set();
  // 旧対象の再取得で新しい版の処置を巻き戻さない。同じ対象内では親が照合した検査順を保つ。
  const sequence = versions.map(v => v.targetId).filter((id, i, all) => id !== all[i - 1]);
  const last = sequence.length - 1;
  // A→B→A では対象 ID だけでは回を特定できない。検査順で可能な最初の位置に対応付ける。
  let cursor = 0;
  const ordered = [];
  function inspectionOrder(id, receipt) {
    if (!sequence.length || id == null) return last;
    const next = sequence.indexOf(id, cursor);
    if (next >= 0) {
      cursor = next;
      return next;
    }
    // 後続にない対象は過去の再照合。最新の位置を進めない。
    const previous = ordered.find(r => r.targetId === id && isDeepStrictEqual(r.receipt, receipt))?.rank ??
      sequence.indexOf(id);
    check(previous >= 0);
    return previous;
  }
  for (const record of records) {
    const input = savedInput(record);
    const summary = savedSummary(record);
    const tests = input?.tests ?? [];
    const explicit = input?.targetId ?? record?.targetId;
    const local = record?.localFindingCount != null || record?.localDecisions != null;
    // 取得失敗に添付された古いテストだけで失敗の対象を推定しない。
    const targetId = explicit ?? (summary != null || local ? tests[0]?.targetId : undefined);
    if (summary != null || local || targetId != null)
      check(digest(targetId) && (record.targetId == null || record.targetId === targetId) &&
        (explicit != null || tests.every(t => t?.targetId === targetId)));
    // 保存時に消える undefined 列は同一性に含めない。検証と集計は渡された原本で行う。
    const receipt = record == null ? null : JSON.parse(JSON.stringify(record));
    ordered.push({ record, input, summary, targetId, local, receipt, rank: inspectionOrder(targetId, receipt) });
  }
  const rounds = Map.groupBy(ordered, row => {
    const ref = row.record?.rawRef;
    if (ref == null) return row;
    check(rawReference(ref));
    return ref;
  });
  for (const copies of rounds.values()) checkOrigins(copies, ledger);
  ordered.sort((a, b) => a.rank - b.rank);

  const receipts = [];
  let lastResult = null;
  let available = null;
  let latest = null;
  for (const { record, input, summary, targetId, local, receipt, rank } of ordered) {
    // 欠測を含め同じ検査回の同一保存物は一度だけ。直前の有効な保存物なら欠測から復帰できる。
    const copy = receipts.find(r => r.rank === rank && isDeepStrictEqual(r.receipt, receipt));
    if (copy) {
      if (copy === lastResult && rank === last) latest = available;
      continue;
    }
    const currentReceipt = { rank, receipt };
    receipts.push(currentReceipt);
    if (summary == null) {
      issues.add('review-unavailable');
      if (!local) {
        latest = null;
        continue;
      }
    }
    lastResult = currentReceipt;
    if (summary?.items === undefined && summary?.bySource === undefined && summary?.outcome === undefined) {
      issues.add('legacy-review');
      available = legacy(record, summary, targetId);
      if (rank === last) latest = available;
      continue;
    }
    const { items, bySource, outcome, head } = summary;
    // 終了判定の入力と結果を別の版から取り違えていないか、ゼロ件のときも照合する。
    check(head == null || input.reviews?.head == null || head === input.reviews.head);
    check(['zero', 'justified', 'blocked'].includes(outcome) && Array.isArray(items) &&
      items.length === summary.total && bySource);
    const blocked = outcome === 'blocked';
    const current = tally(sources);
    const resolved = tally(actions);
    const positions = new Map();
    for (const item of items) {
      const { finding: f } = item;
      check(f.workId === workId && sources.includes(f.source) && digest(f.targetId) &&
        typeof f.rawRef === 'string' && f.rawRef.trim() && count(f.number) && f.number > 0 &&
        typeof item.carried === 'boolean' && typeof item.resolved === 'boolean');
      if (f.source === 'cloud-review') check(typeof f.head === 'string' && /^[a-f0-9]{40}$/.test(f.head));
      if (f.source === 'harness-qa' || f.source === 'harness-reviewer') {
        const attempt = attempts.get(f.attemptId);
        check(attempt?.role === f.source && attempt.targetId === f.targetId);
      }
      if (!item.carried) {
        check(bySource[f.source] === null || (f.targetId === targetId &&
          (f.source !== 'cloud-review' || head == null || f.head === head)));
        current[f.source]++;
      }
      const key = sha256(JSON.stringify([work, f.rawRef, f.number]));
      // 同一 HEAD の Cloud は再照合時に検証 ID だけが変わり得る。
      const origin = sha256(reportOrigin(f.source, f));
      const prior = history.get(key);
      // 同じ HEAD の転記補完などで、保留結果が現行・持ち越し両方の写しを持つ場合がある。
      const duplicate = positions.has(key);
      if (duplicate) check(blocked && !item.resolved && prior.action === null);
      positions.set(key, (positions.get(key) ?? true) && item.carried);
      const details = prior?.details ?? {};
      const fields = ['severity', 'cause', 'location', 'condition'];
      // PR-D が同じ原文位置で訂正後の転記を再確認した場合は、中間の保留結果を要求しない。
      const changed = fields.some(k => f[k] != null && details[k] != null && details[k] !== f[k]);
      const corrected = changed && item.resolved && input.findingDispositions?.some(d =>
        d?.action === item.action && d.status === item.status && isDeepStrictEqual(d.finding, f));
      const conflict = duplicate || (prior?.origin != null && prior.origin !== origin) || (changed && !corrected);
      if (conflict || (blocked && !item.resolved && prior && !prior.origin)) {
        check(blocked && !item.resolved);
        issues.add('review-position-conflict');
        history.set(key, { source: null, action: null, firstSeenCarried: prior.firstSeenCarried });
        continue;
      }
      for (const field of fields) if (f[field] != null) details[field] = f[field];
      check(item.resolved ? actions.includes(item.action) &&
        item.status === (item.action === 'fix' ? 'fixed' : 'non-blocking') : blocked);
      if (item.resolved) resolved[item.action]++;
      history.set(key, { origin, details, source: f.source, action: item.resolved ? item.action : null,
        firstSeenCarried: prior?.firstSeenCarried });
    }
    for (const source of sources) {
      const n = bySource[source];
      check((blocked && n === null) || n === current[source]);
      if (n === null) current[source] = null;
    }
    check(blocked || (outcome === 'zero') === (items.length === 0));
    check(summary.fixed === resolved.fix && summary.accepted === resolved.accept &&
      summary.deferred === resolved.defer &&
      summary.nonBlocking === resolved.refute + resolved.defer + resolved.accept + resolved.duplicate);
    if (record.localFindingCount != null && current['local-review'] !== null)
      check(record.localFindingCount === current['local-review']);
    // 初出はその検査結果内の全写しをまとめて決め、以前の検査結果での初出は保つ。
    let carried = 0;
    for (const [key, carriedOnly] of positions) {
      history.get(key).firstSeenCarried ??= carriedOnly;
      if (carriedOnly) carried++;
    }
    available = { format: 'four-source', target: sha256(JSON.stringify([targetId])), outcome, bySource: current,
      latest: Object.values(current).includes(null) ? null : positions.size - carried, carried };
    if (rank === last) latest = available;
  }
  // 最新の欠測を明示した場合も省略した場合も、最後に確認できた結果を保持する。
  if (latest?.outcome === 'blocked') issues.add('review-blocked');
  if (!latest) issues.add('review-unavailable');
  let observed = null;
  if (history.size || (latest ?? available)?.format === 'four-source' && (latest ?? available).latest !== null) {
    const totals = tally(actions);
    const fixedBySource = tally(sources);
    let pending = 0;
    const items = [];
    for (const [key, { source, action, firstSeenCarried }] of history) {
      if (action === null) pending++;
      else totals[action]++;
      if (action === 'fix') fixedBySource[source]++;
      items.push({ key, source, action, firstSeenCarried });
    }
    observed = { distinct: items.length, actions: totals, fixedBySource, pending, items };
  }
  return { last: latest, ...(!latest && available && { lastAvailable: available }), observed, issues: [...issues] };
}
