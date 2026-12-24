import { isDeepStrictEqual } from 'node:util';
import { reviewModeOf, type LedgerFields } from './work.mjs';
import { ledgerRecord, list } from './work-trials.mjs';
import { incompleteInventory, observationWorkKey, projectLedger, validateInventory } from './observation-input.mjs';
import { observeTeam } from './team-observation.mjs';

export { projectLedger };

const day = 86_400_000;
interface BatchFields {
  schemaVersion?: unknown; scopeId?: unknown; period?: unknown; window?: unknown;
  jobs?: unknown; inventoryComplete?: unknown; comparison?: unknown;
}
interface JobFields {
  project?: unknown; workId?: unknown; ledger?: unknown; inventoryComplete?: unknown;
}
type Issue = { work: string; reason: 'ledger-unavailable' }
  | { work: string; trial: string; reason: 'usage-source-unavailable' };

const fields = (value: unknown): object =>
  value !== null && (typeof value === 'object' || typeof value === 'function') ? value : {};
// バッチ・各仕事・定時窓は分割代入していたため、null と undefined は TypeError のままにする。
function requiredFields(value: unknown) {
  if (value == null) throw new TypeError('missing observation input');
  return fields(value);
}
const serialized = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

// 旧版の投影だけでは方式の由来は分からない。親が同時点の元台帳を選び、保存列を再照合する。
export function reprojectFourSource(saved: unknown, input: unknown) {
  const original: LedgerFields = fields(input);
  if (!ledgerRecord(saved) || Object.hasOwn(saved, 'reviewMode') || !ledgerRecord(original.budget) ||
      !Object.hasOwn(original, 'deadline') || reviewModeOf(original) !== 'four-source' ||
      !Object.hasOwn(original, 'reviewMode')) throw new Error('missing original four-source ledger');
  const projection = projectLedger(original);
  if (projection === null) throw new Error('missing original four-source ledger');
  const { reviewMode, ...previous } = projection;
  // 当時の保存列だけで照合し、編集予約の有無は同時点の原本から投影し直す。
  if (previous.editTracking === 'legacy-reserved' && !Object.hasOwn(saved, 'editTracking'))
    delete previous.editTracking;
  // JSON 保存時に省略される未指定の試行列を許し、旧版が出力しない列は受け取らない。
  if (!isDeepStrictEqual(projectLedger(saved), previous) ||
      !isDeepStrictEqual(serialized(saved), serialized(previous))) {
    throw new Error('conflicting previous projection');
  }
  return projection;
}

function scheduledPeriod(value: unknown) {
  const { kind, endDate, ...other }: { kind?: unknown; endDate?: unknown } = requiredFields(value);
  if (Object.keys(other).length || (kind !== 'daily' && kind !== 'weekly') || typeof endDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) throw new Error('invalid schedule');
  // 曜日と暦日の検査は JST の日付部分に対して行う。ホストのローカル時刻は使わない。
  const date = new Date(endDate + 'T00:00:00Z');
  if (date.toISOString().slice(0, 10) !== endDate ||
      (kind === 'weekly' && date.getUTCDay() !== 3)) throw new Error('invalid closing date');
  const end = Date.parse(endDate + 'T06:00:00+09:00');
  return { start: end - (kind === 'weekly' ? 7 : 1) * day, end };
}

const supplementary = new Set([
  'category', 'difficulty', 'editCoverage', 'inventoryComplete', 'acceptedAt', 'acceptedTarget', 'outcome',
  'outcomeHistory', 'attempts', 'external', 'interventions', 'transcriptions', 'quality',
  'arm', 'match', 'isolated',
]);

function missingInventory(inventoryComplete: unknown, comparison: unknown) {
  validateInventory(inventoryComplete, comparison);
  return incompleteInventory(comparison === undefined ? undefined : fields(comparison));
}

export function observeWorkRecords(value: unknown) {
  const input: BatchFields = requiredFields(value);
  const { schemaVersion, scopeId, period, window, jobs, inventoryComplete, comparison, ...other } = input;
  if (Object.keys(other).length || !list(jobs) ||
      (period === undefined) === (window === undefined)) throw new Error('invalid work batch');

  const records = [];
  const available = new Set<string>();
  const missing = new Set<string>();
  for (const row of jobs) {
    const { project, workId, ledger, ...measurement }: JobFields = requiredFields(row);
    const key = observationWorkKey(project, workId);
    if (ledger === null) {
      // 未取得を試行ゼロにしない。部分的な観測を黙って捨てる入力も許可しない。
      if (Object.keys(measurement).length) throw new Error('unbound measurement');
      missing.add(key);
      continue;
    }
    const source: LedgerFields = fields(ledger);
    if (source.workId !== workId || Object.keys(measurement).some(name => !supplementary.has(name))) {
      throw new Error('invalid work supplement');
    }
    validateInventory(measurement.inventoryComplete);
    available.add(key);
    records.push({ project, work: projectLedger(ledger), measurement });
  }
  if ([...missing].some(key => available.has(key))) throw new Error('inconsistent ledger availability');

  // 同一原観測の照合をカテゴリや期間で分断しない。欠落した台帳の比較登録も未確認。
  const incomplete = missing.size ? missingInventory(inventoryComplete, comparison) : {};
  const report = observeTeam({
    schemaVersion, scopeId, period: window === undefined ? period : scheduledPeriod(window),
    records, inventoryComplete, comparison, ...incomplete,
  });
  const issues = [...missing].sort().map<Issue>(work => ({ work, reason: 'ledger-unavailable' }));
  for (const work of report.works) {
    for (const trial of work.trials) {
      if (trial.source === null) issues.push({ work: work.key, trial: trial.key, reason: 'usage-source-unavailable' });
    }
  }
  return { ...report, intake: { ledgers: available.size, issues } };
}
