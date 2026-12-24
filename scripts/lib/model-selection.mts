import { ledgerRecord, validId, type CheckRole } from './work-trials.mjs';

const sol = 'gpt-6.2-sol';
const newerAstra = 'gpt-6.3-astra';
const priorAstra = 'gpt-6.2-astra';
const routineModels = {
  bounded: 'gpt-6-luna',
  specified: 'gpt-6.1-terra',
  complex: sol,
} as const;
type Agent = 'worker' | 'explorer';
type Routine = keyof typeof routineModels;
type ProbeStatus = 'verified' | 'unobserved' | 'unsupported' | 'blocked' | 'unverified'
  | 'mismatch' | 'launch-failed' | 'missing-turn';

// 実行記録は候補を選ぶ時点ではまだ検証されていない。
export type AgentRequest = { probe?: unknown; direct?: boolean } & (
  | { role: 'parent'; parentModel: string; parentEffort: string; parentSpeed?: string }
  | { role: 'local-review' | CheckRole }
  | { role: Agent; difficulty: Routine; environment?: string }
  | { role: Agent; difficulty: 'hard'; environment: string }
  | { role: Agent; difficulty: 'hard'; direct: true; environment?: string }
);
type Selected = { model: string; effort: string; speed?: string };
type Available = Extract<ProbeStatus, 'verified' | 'unobserved' | 'unsupported'>;
type Recommendation = Selected
  | { model: typeof newerAstra | typeof priorAstra; effort: 'high'; probeStatus: Available }
  | { model: null; reason: 'parent-direct' | Exclude<ProbeStatus, Available> };

const agentRole = (role: unknown): role is Agent => role === 'worker' || role === 'explorer';
const routine = (value: unknown): value is Routine =>
  typeof value === 'string' && Object.hasOwn(routineModels, value);
const identifier = (value: unknown): value is string => typeof value === 'string' && /^\S+$/.test(value);

// environment は実行面・アカウントの範囲と環境更新を識別するローカル別名。
export function astraProbeStatus(environment: unknown, probe: unknown): ProbeStatus {
  if (!validId(environment)) throw new Error('invalid execution environment');
  if (!ledgerRecord(probe) || probe.environment !== environment) return 'unobserved';
  if (probe.availability === 'blocked') return 'blocked';

  const { request, launch, saved, acceptance } = probe;
  if (request == null && launch == null && saved == null && acceptance == null) {
    return probe.availability === 'unsupported' ? 'unsupported' : 'unobserved';
  }
  const isCandidate = (value: unknown): value is Record<string, unknown> & { model: typeof newerAstra; effort: 'high' } =>
    ledgerRecord(value) && value.model === newerAstra && value.effort === 'high';
  if (!isCandidate(request) || !agentRole(request.role) || !validId(request.attempt)) return 'unverified';
  if (!ledgerRecord(launch) || !validId(launch.attempt)) return 'unverified';
  if (launch.attempt !== request.attempt) return 'mismatch';
  if (launch.state === 'failed') return 'launch-failed';
  if (probe.availability === 'unsupported') return 'mismatch';
  if (launch.state !== 'started' || !validId(launch.child) || !validId(launch.turn)) return 'unverified';
  if ((launch.model !== undefined && launch.model !== request.model) ||
      (launch.effort !== undefined && launch.effort !== request.effort)) return 'mismatch';
  if (saved == null) return 'missing-turn';
  if (!isCandidate(saved) || saved.child !== launch.child || saved.turn !== launch.turn) return 'mismatch';
  return ledgerRecord(acceptance) && acceptance.accepted === true &&
    acceptance.attempt === request.attempt && acceptance.turn === saved.turn
    ? 'verified' : 'unverified';
}

// この判断は実行や設定変更を行わない。起動後は今回の保存ターンも照合する。
export function agentRecommendation(request: AgentRequest & { role: 'local-review' }): { model: typeof sol; effort: 'low' };
export function agentRecommendation(request: AgentRequest): Recommendation;
export function agentRecommendation({ role, difficulty, environment, probe, parentModel, parentEffort, parentSpeed, direct }: {
  role: unknown; difficulty?: unknown; environment?: unknown; probe?: unknown;
  parentModel?: unknown; parentEffort?: unknown; parentSpeed?: unknown; direct?: unknown;
}): Recommendation {
  if (role === 'parent') {
    // 本人が選択済みの識別子を保持する。利用可否や比較群はここでは判定しない。
    if (!identifier(parentModel) || !identifier(parentEffort) ||
        (parentSpeed !== undefined && !identifier(parentSpeed))) {
      throw new Error('parent selection required');
    }
    const selection: Selected = { model: parentModel, effort: parentEffort };
    if (parentSpeed !== undefined) selection.speed = parentSpeed;
    return selection;
  }
  if (role === 'local-review') return { model: sol, effort: 'low' };
  if (role === 'harness-qa' || role === 'harness-reviewer') return { model: sol, effort: 'high' };
  if (!agentRole(role)) throw new Error('invalid agent role');
  if (difficulty !== 'hard' && !routine(difficulty)) throw new Error('invalid task difficulty');
  if (direct === true) return { model: null, reason: 'parent-direct' };
  if (difficulty !== 'hard') return { model: routineModels[difficulty], effort: 'high' };

  const status = astraProbeStatus(environment, probe);
  if (status !== 'verified' && status !== 'unsupported' && status !== 'unobserved') return { model: null, reason: status };
  return { model: status === 'unsupported' ? priorAstra : newerAstra, effort: 'high', probeStatus: status };
}
