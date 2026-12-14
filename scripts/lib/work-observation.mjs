import { isDeepStrictEqual } from 'node:util';
import { ledgerRoles, reviewModeOf, validId } from './work.mjs';
import { validStart } from './work-trials.mjs';
import { observationWorkKey, observeTeam } from './team-observation.mjs';

const day = 86_400_000;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// 呼び出し側で readLedger の直後、標準入力に渡す前にも使える。
// 実行担当名、所有パス、依存関係、自由記述などは観測に渡さない。
export function projectLedger(work) {
  if (work === null) return null;
  const { workId, start, attempts } = work;
  const reviewMode = reviewModeOf(work);
  if (!validId(workId) || !validStart(reviewMode, start) || !Array.isArray(attempts)) throw new Error('invalid ledger');
  const roles = ledgerRoles(reviewMode);
  const marker = Object.hasOwn(work, 'reviewMode') ? { reviewMode } : {};
  return { workId, start, ...marker, attempts: attempts.map(({ id, role, kind, state, started, ended, targetId }) => {
    if (!validId(id) || !roles.includes(role) ||
        (kind != null && !['initial', 'fix', 'infra-retry'].includes(kind)) ||
        !['running', 'completed', 'failed', 'stopped'].includes(state) ||
        !Number.isSafeInteger(started) || (ended != null && !Number.isSafeInteger(ended))) {
      throw new Error('invalid ledger trial');
    }
    // 従来の観測と同じく、未確認の対象値は渡さず照合済みの追補を使う。
    const trial = { id, role, kind, state, started, ended };
    if (typeof targetId === 'string' && /^[a-f0-9]{64}$/.test(targetId)) trial.targetId = targetId;
    return trial;
  }) };
}

// 旧版の投影だけでは方式の由来は分からない。親が同時点の元台帳を選び、保存列を再照合する。
export function reprojectFourSource(saved, original) {
  if (!record(saved) || Object.hasOwn(saved, 'reviewMode') || !record(original?.budget) ||
      !Object.hasOwn(original, 'deadline') || reviewModeOf(original) !== 'four-source' ||
      !Object.hasOwn(original, 'reviewMode')) throw new Error('missing original four-source ledger');
  const projection = projectLedger(original);
  const { reviewMode, ...previous } = projection;
  // JSON 保存時に省略される未指定の試行列を許し、旧版が出力しない列は受け取らない。
  if (!isDeepStrictEqual(projectLedger(saved), previous) ||
      !isDeepStrictEqual(JSON.parse(JSON.stringify(saved)), JSON.parse(JSON.stringify(previous)))) {
    throw new Error('conflicting previous projection');
  }
  return projection;
}

function scheduledPeriod({ kind, endDate, ...other }) {
  if (Object.keys(other).length || !['daily', 'weekly'].includes(kind) || typeof endDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) throw new Error('invalid schedule');
  // 曜日と暦日の検査は JST の日付部分に対して行う。ホストのローカル時刻は使わない。
  const date = new Date(endDate + 'T00:00:00Z');
  if (date.toISOString().slice(0, 10) !== endDate ||
      (kind === 'weekly' && date.getUTCDay() !== 3)) throw new Error('invalid closing date');
  const end = Date.parse(endDate + 'T06:00:00+09:00');
  return { start: end - (kind === 'weekly' ? 7 : 1) * day, end };
}

const supplementary = new Set([
  'category', 'difficulty', 'inventoryComplete', 'acceptedAt', 'acceptedTarget', 'outcome',
  'outcomeHistory', 'attempts', 'external', 'interventions', 'transcriptions', 'quality',
  'arm', 'match', 'isolated',
]);

export function observeWorkRecords(input) {
  const { schemaVersion, scopeId, period, window, jobs, inventoryComplete = false, comparison, ...other } = input;
  if (Object.keys(other).length || !Array.isArray(jobs) || typeof inventoryComplete !== 'boolean' ||
      (period === undefined) === (window === undefined)) throw new Error('invalid work batch');

  const records = [];
  const available = new Set();
  const missing = new Set();
  for (const { project, workId, ledger, ...measurement } of jobs) {
    const key = observationWorkKey(project, workId);
    if (ledger === null) {
      // 未取得を試行ゼロにしない。部分的な観測を黙って捨てる入力も許可しない。
      if (Object.keys(measurement).length) throw new Error('unbound measurement');
      missing.add(key);
      continue;
    }
    if (ledger?.workId !== workId || Object.keys(measurement).some(name => !supplementary.has(name)) ||
        (measurement.inventoryComplete !== undefined && typeof measurement.inventoryComplete !== 'boolean')) {
      throw new Error('invalid work supplement');
    }
    available.add(key);
    records.push({ project, work: projectLedger(ledger), measurement });
  }
  if ([...missing].some(key => available.has(key))) throw new Error('inconsistent ledger availability');

  // 同一原観測の照合をカテゴリや期間で分断しない。欠落した台帳の比較登録も未確認。
  if (comparison !== undefined && (!record(comparison) ||
      (comparison.inventoryComplete !== undefined && typeof comparison.inventoryComplete !== 'boolean'))) {
    throw new Error('invalid comparison');
  }
  const report = observeTeam({
    schemaVersion, scopeId, period: window === undefined ? period : scheduledPeriod(window),
    records, inventoryComplete: inventoryComplete && !missing.size,
    comparison: missing.size && comparison ? { ...comparison, inventoryComplete: false } : comparison,
  });
  const issues = [...missing].sort().map(work => ({ work, reason: 'ledger-unavailable' }));
  for (const work of report.works) {
    for (const trial of work.trials) {
      if (trial.source === null) issues.push({ work: work.key, trial: trial.key, reason: 'usage-source-unavailable' });
    }
  }
  return { ...report, intake: { ledgers: available.size, issues } };
}
