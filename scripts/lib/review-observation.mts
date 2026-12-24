import { isDeepStrictEqual } from 'node:util';
import { roleReports } from './review-checks.mjs';
import { attributableFinding, attributableReview, rawReference, reportFields, reportOrigin } from './review-sources.mjs';
import { sha256 } from './target.mjs';
import { reviewModeOf, sameReviewMode } from './work.mjs';
import { digest, list } from './work-trials.mjs';

import type { FindingSummary } from './review-decisions.mjs';
import type { ReferenceFields, ReportFinding, ReviewWork } from './review-sources.mjs';
import type { LedgerFields } from './work.mjs';

type Source = ReportFinding['source'];
type Outcome = NonNullable<FindingSummary['outcome']>;
type Action = keyof typeof emptyActions;
type Ledger = ReviewWork & LedgerFields;
const emptyActions = { fix: 0, refute: 0, defer: 0, accept: 0, duplicate: 0 };
const emptySources: Record<Source, number> =
  { 'harness-qa': 0, 'harness-reviewer': 0, 'local-review': 0, 'cloud-review': 0 };
const isAction = (value: unknown): value is Action => typeof value === 'string' && Object.hasOwn(emptyActions, value);
const isSource = (value: unknown): value is Source => typeof value === 'string' && Object.hasOwn(emptySources, value);
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('conflicting review evidence');
}

// 親が選んだ保存物は部分取得や旧形式を含む。現行 finish の確定結果とは扱わない。
interface DecisionFields {
  action?: unknown; status?: unknown; finding?: unknown;
}
interface LocalDecision extends DecisionFields {
  targetId?: unknown; confirmed?: unknown; turn?: unknown; number?: unknown;
}
interface SummaryFields {
  outcome?: unknown; head?: unknown; total?: unknown; fixed?: unknown; nonBlocking?: unknown;
  deferred?: unknown; accepted?: unknown; bySource?: Partial<Record<Source, unknown>> | null;
  items?: (DecisionFields & { finding: ReferenceFields; carried?: unknown; resolved?: unknown })[] | null;
}
interface InputFields {
  workId?: unknown; work?: LedgerFields | null; targetId?: unknown; roles?: unknown;
  tests?: readonly { targetId?: unknown }[] | null;
  reviews?: { head?: unknown; local?: unknown; cloud?: unknown; previous?: unknown } | null;
  findingDispositions?: readonly DecisionFields[] | null;
}
interface ResultFields {
  findingSummary?: SummaryFields | null;
}
interface SavedReview extends InputFields, ResultFields {
  input?: InputFields | null; result?: ResultFields | null; decision?: ResultFields | null;
  rawRef?: unknown; localFindingCount?: unknown; localDecisions?: LocalDecision[] | null;
}
type ReviewCopy = SavedReview | null | undefined;
interface Receipt {
  rank: number; receipt: unknown;
}
interface Inspection extends Receipt {
  record: ReviewCopy; input: InputFields | null | undefined; summary: SummaryFields | null | undefined;
  targetId: unknown; local: boolean;
}

interface LegacyObservation {
  roles: number | null; local: number | null; localActions: typeof emptyActions | null; localUnconfirmed?: number;
}
type Result =
  | { format: 'legacy'; target: string; latest: null; carried: null; observed: LegacyObservation }
  | { format: 'four-source'; target: string; latest: number | null; carried: number;
      outcome: Outcome; bySource: Record<Source, number | null> };
type Position = { firstSeenCarried: boolean | undefined } & (
  | { source: Source; action: Action | null; origin: string; details: ReferenceFields }
  | { source: null; action: null; origin?: never; details?: never }
);
type Issue = 'review-unavailable' | 'legacy-review' | 'review-position-conflict' | 'review-blocked';

// 旧 finish は外部所見を含まない。原文位置のない数値を履歴に足さない。
function legacy(record: SavedReview, summary: SummaryFields | null | undefined, targetId: unknown): Result {
  const { localFindingCount: local, localDecisions } = record;
  let roles: number | null = null;
  if (summary != null) {
    check(count(summary.total));
    roles = summary.total;
  }
  check(local == null || count(local));
  const observed: LegacyObservation = { roles, local: local ?? null, localActions: null };
  if (localDecisions != null) {
    check(Array.isArray(localDecisions) && (local == null || localDecisions.length <= local) && digest(targetId));
    const numbers = new Set<number>();
    const totals = { ...emptyActions };
    for (const d of localDecisions) {
      check(d.targetId === targetId && d.confirmed === true && d.status === 'non-blocking' &&
        isAction(d.action) && d.action !== 'fix' && count(d.number) && d.number > 0 && (local == null || d.number <= local) &&
        !numbers.has(d.number) && d.turn && d.turn === localDecisions[0].turn);
      numbers.add(d.number);
      totals[d.action]++;
    }
    if (local === 0 || localDecisions.length) observed.localActions = totals;
    if (local != null && localDecisions.length < local) observed.localUnconfirmed = local - localDecisions.length;
  }
  return { format: 'legacy', target: sha256(JSON.stringify([targetId])), latest: null, carried: null, observed };
}

// 部分取得した仕事 ID だけの参照には台帳の情報がない。方式の欄を削った元台帳は参照と区別する。
function refersToWork(ledger: Ledger, work: InputFields['work']) {
  if (work == null) return true;
  if (work.workId !== ledger.workId) return false;
  const idOnly = Object.hasOwn(work, 'workId') && Object.getOwnPropertyNames(work).length === 1;
  return idOnly ? reviewModeOf(work) !== null : sameReviewMode(ledger, work);
}

function readReview(ledger: Ledger, record: ReviewCopy) {
  const input = record?.input ?? record;
  const summary = (record?.result ?? record?.decision ?? record)?.findingSummary;
  check((record?.workId == null || record.workId === ledger.workId) &&
    (input?.workId == null || input.workId === ledger.workId) && refersToWork(ledger, input?.work));
  if (summary != null && Object.hasOwn(summary, 'reviewMode')) check(sameReviewMode(ledger, summary));
  return { input, summary };
}

// 旧集計を再判定しない。同じ回で一つの原文を別の経路・試行の証拠にできない。
function checkOrigins(copies: readonly Inspection[], original: Ledger) {
  if (!copies.some(row => row.summary?.outcome === 'zero' || row.summary?.outcome === 'justified')) return;
  const owners = new Map<string, string>();
  function claim(source: Source, report: ReferenceFields) {
    if (!rawReference(report.rawRef)) return;
    const owner = reportOrigin(source, report);
    check(!owners.has(report.rawRef) || owners.get(report.rawRef) === owner);
    owners.set(report.rawRef, owner);
  }
  for (const { input, summary } of copies) {
    for (const [source, report] of [['local-review', input?.reviews?.local], ['cloud-review', input?.reviews?.cloud]] as const) {
      if (attributableReview(source, report, original.workId)) claim(source, report);
    }
    for (const { reply: value, matches } of roleReports(original, input?.roles)) {
      const reply = reportFields(value);
      if (matches.length && reply?.agent && digest(reply.targetId)) claim(matches[0].role, reply);
    }
    const previous = input?.reviews?.previous;
    if (list(previous)) for (const finding of previous) {
      if (attributableFinding(finding, original, 'four-source')) claim(finding.source, finding);
    }
    for (const { finding } of summary?.items ?? []) {
      check(isSource(finding.source));
      claim(finding.source, finding);
    }
  }
}

// 親が保存した finish の写しを検査順で渡す。採否を再判定せず、原文の同じ位置を一度だけ数える。
export function reviewObservation(work: string, ledger: Ledger, records: readonly ReviewCopy[],
  versions: readonly { targetId?: unknown }[] = []) {
  // 未対応の方式を4経路の内訳として集計しない。
  const mode = reviewModeOf(ledger);
  check(list(records) && (mode === 'four-source' || mode === 'two-source' && records.length === 0));
  const { workId } = ledger;
  const attempts = new Map(ledger.attempts.map(a => [a.id, a]));
  const history = new Map<string, Position>();
  const issues = new Set<Issue>();
  // 旧対象の再取得で新しい版の処置を巻き戻さない。同じ対象内では親が照合した検査順を保つ。
  const sequence = versions.map(v => v.targetId).filter((id, i, all) => id !== all[i - 1]);
  const last = sequence.length - 1;
  // A→B→A では対象 ID だけでは回を特定できない。検査順で可能な最初の位置に対応付ける。
  let cursor = 0;
  const ordered: Inspection[] = [];
  function inspectionOrder(id: unknown, receipt: unknown) {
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
    const { input, summary } = readReview(ledger, record);
    const tests = input?.tests ?? [];
    const explicit = input?.targetId ?? record?.targetId;
    const local = record?.localFindingCount != null || record?.localDecisions != null;
    // 取得失敗に添付された古いテストだけで失敗の対象を推定しない。
    const targetId = explicit ?? (summary != null || local ? tests[0]?.targetId : undefined);
    if (summary != null || local || targetId != null)
      check(digest(targetId) && (record?.targetId == null || record.targetId === targetId) &&
        (explicit != null || tests.every(t => t?.targetId === targetId)));
    // 保存時に消える undefined 列は同一性に含めない。検証と集計は渡された原本で行う。
    const receipt: unknown = record == null ? null : JSON.parse(JSON.stringify(record));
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

  const receipts: Receipt[] = [];
  let lastResult: Receipt | null = null;
  let available: Result | null = null;
  let latest: Result | null = null;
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
    check(record != null && input != null);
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
    check((outcome === 'zero' || outcome === 'justified' || outcome === 'blocked') && Array.isArray(items) &&
      items.length === summary.total && bySource);
    const blocked = outcome === 'blocked';
    const current = { ...emptySources };
    const resolved = { ...emptyActions };
    const positions = new Map<string, boolean>();
    for (const item of items) {
      const { finding: f } = item;
      check(f.workId === workId && isSource(f.source) && digest(f.targetId) &&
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
      if (duplicate) check(blocked && !item.resolved && prior?.action === null);
      positions.set(key, (positions.get(key) ?? true) && item.carried);
      const details = prior?.details ?? {};
      const fields = ['severity', 'cause', 'location', 'condition'] as const;
      // PR-D が同じ原文位置で訂正後の転記を再確認した場合は、中間の保留結果を要求しない。
      const changed = fields.some(k => f[k] != null && details[k] != null && details[k] !== f[k]);
      const corrected = changed && item.resolved && input.findingDispositions?.some(d =>
        d?.action === item.action && d.status === item.status && isDeepStrictEqual(d.finding, f));
      const conflict = duplicate || (prior?.origin != null && prior.origin !== origin) || (changed && !corrected);
      if (conflict || (blocked && !item.resolved && prior && !prior.origin)) {
        check(blocked && !item.resolved && prior);
        issues.add('review-position-conflict');
        history.set(key, { source: null, action: null, firstSeenCarried: prior.firstSeenCarried });
        continue;
      }
      for (const field of fields) if (f[field] != null) details[field] = f[field];
      let action: Action | null = null;
      if (item.resolved) {
        check(isAction(item.action) && item.status === (item.action === 'fix' ? 'fixed' : 'non-blocking'));
        action = item.action;
        resolved[action]++;
      } else check(blocked);
      history.set(key, { origin, details, source: f.source, action,
        firstSeenCarried: prior?.firstSeenCarried });
    }
    const counts: Record<Source, number | null> = { ...current };
    for (const source of Object.keys(emptySources)) {
      check(isSource(source));
      const n = bySource[source];
      check((blocked && n === null) || n === current[source]);
      if (n === null) counts[source] = null;
    }
    check(blocked || (outcome === 'zero') === (items.length === 0));
    check(summary.fixed === resolved.fix && summary.accepted === resolved.accept &&
      summary.deferred === resolved.defer &&
      summary.nonBlocking === resolved.refute + resolved.defer + resolved.accept + resolved.duplicate);
    if (record.localFindingCount != null && counts['local-review'] !== null)
      check(record.localFindingCount === counts['local-review']);
    // 初出はその検査結果内の全写しをまとめて決め、以前の検査結果での初出は保つ。
    let carried = 0;
    for (const [key, carriedOnly] of positions) {
      const position = history.get(key);
      check(position);
      position.firstSeenCarried ??= carriedOnly;
      if (carriedOnly) carried++;
    }
    available = { format: 'four-source', target: sha256(JSON.stringify([targetId])), outcome, bySource: counts,
      latest: Object.values(counts).includes(null) ? null : positions.size - carried, carried };
    if (rank === last) latest = available;
  }
  // 最新の欠測を明示した場合も省略した場合も、最後に確認できた結果を保持する。
  if (latest?.format === 'four-source' && latest.outcome === 'blocked') issues.add('review-blocked');
  if (!latest) issues.add('review-unavailable');
  let observed = null;
  const known = latest ?? available;
  if (history.size || known?.format === 'four-source' && known.latest !== null) {
    const totals = { ...emptyActions };
    const fixedBySource = { ...emptySources };
    let pending = 0;
    const items = [];
    for (const [key, { source, action, firstSeenCarried }] of history) {
      check(firstSeenCarried !== undefined);
      if (action === null) pending++;
      else totals[action]++;
      if (action === 'fix') fixedBySource[source]++;
      items.push({ key, source, action, firstSeenCarried });
    }
    observed = { distinct: items.length, actions: totals, fixedBySource, pending, items };
  }
  return { last: latest, ...(!latest && available && { lastAvailable: available }), observed, issues: [...issues] };
}
