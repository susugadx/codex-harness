import { validId } from './work.mjs';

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
  if (!isCandidate(request) || request.role !== 'explorer' || !validId(request.attempt)) return 'unverified';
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
export function agentRecommendation({ role, difficulty, environment, probe, parentEffort, direct }) {
  if (role === 'parent') {
    if (!['high', 'xhigh'].includes(parentEffort)) throw new Error('parent selection required');
    return { model: sol, effort: parentEffort };
  }
  if (['harness-qa', 'harness-reviewer', 'local-review'].includes(role)) {
    return { model: sol, effort: 'high' };
  }
  if (!astraRoles.includes(role)) throw new Error('invalid agent role');
  if (difficulty === 'bounded' && direct === true) return { model: null, reason: 'parent-direct' };
  if (Object.hasOwn(routineModels, difficulty)) return { model: routineModels[difficulty], effort: 'high' };
  if (difficulty !== 'hard') throw new Error('invalid task difficulty');

  const status = astraProbeStatus(environment, probe);
  if (!['verified', 'unsupported', 'unobserved'].includes(status)) return { model: null, reason: status };
  return { model: status === 'verified' ? newerAstra : priorAstra, effort: 'high', probeStatus: status };
}
