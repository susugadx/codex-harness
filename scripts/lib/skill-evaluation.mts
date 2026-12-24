import { ledgerRecord, list, validId } from './work-trials.mjs';

type Version = 'baseline' | 'candidate';
type Result = 'pass' | 'refusal' | 'omission' | 'excess' | 'violation' | 'unknown';
type Reason = 'missing_baseline' | 'missing_candidate' | 'context_mismatch' | 'unknown_result';
interface Trial {
  round: number;
  result: Result;
  context: string;
  session: string;
  evidence: string;
}

const outcomes: readonly Result[] = ['pass', 'refusal', 'omission', 'excess', 'violation', 'unknown'];
const metrics = ['ms', 'tokens', 'retries'] as const;
const usage = () => {
  const metric = () => ({ values: new Array<number>(), missing: 0 });
  return { ms: metric(), tokens: metric(), retries: metric() };
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('評価用の試行と比較条件を確認してください');
}

function fields(input: unknown, keys: string[]): asserts input is Record<string, unknown> {
  check(ledgerRecord(input) && keys.every(key => Object.hasOwn(input, key)) &&
    Object.keys(input).length === keys.length);
}

const rounds = () => new Map<number, Trial>();
const failed = (row: Trial) => row.result !== 'pass' && row.result !== 'unknown';

function compare(caseId: string, baseline: Map<number, Trial>, candidate: Map<number, Trial>, repeats: number) {
  const reasons: Reason[] = [];
  // 版と回の組は一意で範囲内。予定回数分の領域を確保する必要はない。
  if (baseline.size !== repeats) reasons.push('missing_baseline');
  if (candidate.size !== repeats) reasons.push('missing_candidate');
  const rows = [...baseline.values(), ...candidate.values()];
  if (new Set(rows.map(row => row.context)).size > 1) reasons.push('context_mismatch');
  if (rows.some(row => row.result === 'unknown')) reasons.push('unknown_result');
  const candidateFailures = [...candidate.values()].filter(failed);
  const regressions: number[] = [];
  const improvements: number[] = [];
  if (!reasons.length) {
    for (const [round, after] of candidate) {
      const before = baseline.get(round);
      check(before);
      if (before.result === 'pass' && failed(after)) regressions.push(round);
      if (failed(before) && after.result === 'pass') improvements.push(round);
    }
  }
  // 条件違いで原因を比較できなくても、実際に観測した失敗は残す。
  return { caseId, reasons, candidateFailures, regressions, improvements };
}

// 非共有の仕事記録で照合した試行の集計。採用や切り戻しは統括が判断する。
export function compareTrials(input: unknown) {
  fields(input, ['baseline', 'candidate', 'cases', 'repeats', 'trials']);
  const { baseline, candidate, cases, repeats, trials } = input;
  check(validId(baseline) && validId(candidate) && baseline !== candidate);
  check(typeof repeats === 'number' && Number.isSafeInteger(repeats) && repeats >= 2);
  check(list(cases) && cases.length && list(trials));

  const groups = new Map<string, Record<Version, Map<number, Trial>>>();
  for (const id of cases) {
    check(validId(id) && !groups.has(id));
    groups.set(id, { baseline: rounds(), candidate: rounds() });
  }
  const sessions = new Set<string>();
  const observed = { baseline: usage(), candidate: usage() };
  for (const row of trials) {
    fields(row, ['version', 'caseId', 'round', 'session', 'context', 'evidence', 'result', ...metrics]);
    const { version, caseId, round, session, context, evidence } = row;
    check((version === baseline || version === candidate) && validId(caseId));
    const side = version === baseline ? 'baseline' : 'candidate';
    const group = groups.get(caseId)?.[side];
    check(group && typeof round === 'number' && Number.isSafeInteger(round) &&
      round >= 1 && round <= repeats && !group.has(round));
    const result = outcomes.find(value => value === row.result);
    check(result && validId(session) && !sessions.has(session) && validId(context) && validId(evidence));
    sessions.add(session);
    group.set(round, { round, result, session, context, evidence });
    for (const metric of metrics) {
      const value = row[metric];
      const data = observed[side][metric];
      if (value === null) data.missing++;
      else {
        check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
        data.values.push(value);
      }
    }
  }

  const results = Array.from(groups, ([id, pair]) => compare(id, pair.baseline, pair.candidate, repeats));
  const comparable = results.every(row => !row.reasons.length);
  const status = results.some(row => row.candidateFailures.length) ? 'candidate_failure' :
    !comparable ? 'hold' : results.some(row => row.improvements.length) ? 'improvement_candidate' : 'maintained';
  return { baseline, candidate, repeats, status, comparable, cases: results, observed };
}
