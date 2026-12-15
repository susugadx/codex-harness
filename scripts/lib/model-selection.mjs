import { validId } from './work-trials.mjs';

const sol = 'gpt-6.2-sol';
const newerAstra = 'gpt-6.3-astra';
const priorAstra = 'gpt-6.2-astra';
const routineModels = {
  bounded: 'gpt-6-luna',
  specified: 'gpt-6.1-terra',
  complex: sol,
};
const astraRoles = ['worker', 'explorer'];

// environment は実行面・アカウントの範囲と環境更新を識別するローカル別名。
export function astraProbeStatus(environment, probe) {
  if (!validId(environment)) throw new Error('invalid execution environment');
  if (probe?.environment !== environment) return 'unobserved';
  if (probe.availability === 'blocked') return 'blocked';

  const { request, launch, saved, acceptance } = probe;
  if (request == null && launch == null && saved == null && acceptance == null) {
    return probe.availability === 'unsupported' ? 'unsupported' : 'unobserved';
  }
  const isCandidate = value => value?.model === newerAstra && value.effort === 'high';
  if (!isCandidate(request) || !astraRoles.includes(request.role) || !validId(request.attempt)) return 'unverified';
  if (!launch || !validId(launch.attempt)) return 'unverified';
  if (launch.attempt !== request.attempt) return 'mismatch';
  if (launch.state === 'failed') return 'launch-failed';
  if (probe.availability === 'unsupported') return 'mismatch';
  if (launch.state !== 'started' || !validId(launch.child) || !validId(launch.turn)) return 'unverified';
  if ((launch.model !== undefined && launch.model !== request.model) ||
      (launch.effort !== undefined && launch.effort !== request.effort)) return 'mismatch';
  if (saved == null) return 'missing-turn';
  if (saved.child !== launch.child || saved.turn !== launch.turn || !isCandidate(saved)) return 'mismatch';
  return acceptance?.accepted === true && acceptance.attempt === request.attempt && acceptance.turn === saved.turn
    ? 'verified' : 'unverified';
}

// この判断は実行や設定変更を行わない。起動後は今回の保存ターンも照合する。
export function agentRecommendation({ role, difficulty, environment, probe, parentModel, parentEffort, parentSpeed, direct }) {
  if (role === 'parent') {
    // 本人が選択済みの識別子を保持する。利用可否や比較群はここでは判定しない。
    const selection = { model: parentModel, effort: parentEffort };
    if (parentSpeed !== undefined) selection.speed = parentSpeed;
    if (!Object.values(selection).every(value => typeof value === 'string' && /^\S+$/.test(value))) {
      throw new Error('parent selection required');
    }
    return selection;
  }
  if (role === 'local-review') return { model: sol, effort: 'low' };
  if (['harness-qa', 'harness-reviewer'].includes(role)) return { model: sol, effort: 'high' };
  if (!astraRoles.includes(role)) throw new Error('invalid agent role');
  if (!Object.hasOwn(routineModels, difficulty) && difficulty !== 'hard') throw new Error('invalid task difficulty');
  if (direct === true) return { model: null, reason: 'parent-direct' };
  if (Object.hasOwn(routineModels, difficulty)) return { model: routineModels[difficulty], effort: 'high' };

  const status = astraProbeStatus(environment, probe);
  if (!['verified', 'unsupported', 'unobserved'].includes(status)) return { model: null, reason: status };
  return { model: status === 'unsupported' ? priorAstra : newerAstra, effort: 'high', probeStatus: status };
}
