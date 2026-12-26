import { ledgerRecord, list, validId } from './work-trials.mjs';

export interface CheckSpec {
  id: string;
  required: boolean;
  needs: readonly string[];
}

const states = Object.freeze(['passed', 'not-applicable', 'failed', 'target-unavailable', 'start-failed',
  'not-run', 'unconfirmed'] as const);

export interface CheckResult {
  id: string;
  required: boolean;
  state: typeof states[number];
  // 起動を見送った原因の直接依存。起動した検査では空。
  blockedBy: readonly string[];
  // run が投げた値。結果を確認できない原因の調査に限って使う。
  error?: unknown;
}
type Outcome = Pick<CheckResult, 'id' | 'state'>;

// 検証後に間引き・差し替えた一覧を実行しない。
const plans = new WeakSet<readonly CheckSpec[]>();

function uniqueIds(value: unknown, label: string) {
  if (!list(value)) throw new Error(`${label}の一覧が不正です`);
  // 配列の空きも undefined として検査する。
  const ids = Array.from(value, id => {
    if (!validId(id)) throw new Error(`${label}に不正な検査 ID があります`);
    return id;
  });
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  if (repeated !== undefined) throw new Error(`${label}が重複しています: ${repeated}`);
  return ids;
}

function readSpec(value: unknown): CheckSpec {
  if (!ledgerRecord(value)) throw new Error('検査定義が不正です');
  const { id, required, needs } = value;
  if (!validId(id)) throw new Error('検査定義に不正な検査 ID があります');
  if (typeof required !== 'boolean') throw new Error(`必須・任意の区別がありません: ${id}`);
  return Object.freeze({ id, required, needs: Object.freeze(uniqueIds(needs, `${id} の依存`)) });
}

// requiredIds は検査定義とは別に案件が管理する必須集合。定義からの欠落と任意への格下げを検出する。
export function planChecks(specs: readonly CheckSpec[], requiredIds: readonly string[]): readonly CheckSpec[] {
  if (!list(specs)) throw new Error('検査定義の一覧が不正です');
  const pending = Array.from(specs, readSpec);
  const ids = new Set(uniqueIds(pending.map(spec => spec.id), '検査定義'));
  const required = new Set(uniqueIds(requiredIds, '必須検査'));
  if (!required.size) throw new Error('必須検査が0件です');
  for (const id of required) if (!ids.has(id)) throw new Error(`必須検査の定義がありません: ${id}`);
  for (const spec of pending) {
    if (spec.required !== required.has(spec.id)) throw new Error(`必須・任意の区別が一致しません: ${spec.id}`);
    const missing = spec.needs.find(id => !ids.has(id));
    if (missing !== undefined) throw new Error(`${spec.id} の依存を解決できません: ${missing}`);
  }

  // 依存の解けた検査のうち定義順で最初のものを選び、環境によらず同じ順序にする。
  const plan: CheckSpec[] = [];
  const placed = new Set<string>();
  while (pending.length) {
    const next = pending.findIndex(spec => spec.needs.every(id => placed.has(id)));
    if (next < 0) throw new Error(`依存が循環しています: ${pending.map(spec => spec.id).join(', ')}`);
    const [spec] = pending.splice(next, 1);
    plan.push(spec);
    placed.add(spec.id);
  }
  plans.add(plan);
  return Object.freeze(plan);
}

async function runCheck(spec: CheckSpec, run: (spec: CheckSpec) => Outcome | Promise<Outcome>) {
  try {
    const { id, state } = await run(spec);
    // 別の検査の応答や未知の状態を、この検査の結果に数えない。
    return { state: id === spec.id && states.includes(state) ? state : 'unconfirmed' } as const;
  } catch (error) {
    return { state: 'unconfirmed', error } as const;
  }
}

// run は案件が用意した信頼済みの関数。処理の起動・停止確認と原本の保存、または先行結果の照合を担う。
export async function executeChecks(plan: readonly CheckSpec[],
  run: (spec: CheckSpec) => Outcome | Promise<Outcome>): Promise<readonly CheckResult[]> {
  if (!plans.has(plan)) throw new Error('planChecks が返した計画を渡してください');
  if (typeof run !== 'function') throw new Error('検査の実行関数がありません');
  const results: CheckResult[] = [];
  const satisfied = new Set<string>();
  for (const spec of plan) {
    const { id, required } = spec;
    const blockedBy = spec.needs.filter(need => !satisfied.has(need));
    const result: CheckResult = blockedBy.length
      ? { id, required, state: 'not-run', blockedBy }
      : { id, required, blockedBy, ...await runCheck(spec, run) };
    if (result.state === 'passed' || result.state === 'not-applicable') satisfied.add(id);
    results.push(result);
  }
  return results;
}
