import { reserve, settle } from '../../scripts/lib/work.mjs';

// 正常な原文の準備だけを共用する。検査の欠落・不正・処置と期待結果は各試験で指定する。
export function externalReviews({ workId, targetId, head, localRef, cloudRef, mappingEvidence, ciEvidence }) {
  const report = { workId, targetId, verified: true, readOk: true, complete: true, count: 0 };
  return {
    head, mapping: { targetId, head, evidence: mappingEvidence },
    local: { ...report, rawRef: localRef, findings: [], model: 'gpt-6.2-sol', effort: 'high', fullInput: true, exit: 0 },
    cloud: { ...report, rawRef: cloudRef, findings: [], head, thorough: true, settingRef: 'settings' },
    ci: { head, passed: true, evidence: ciEvidence },
    previous: []
  };
}

export function completedRole({ work, targetId }, role, attemptId, rawRef, task) {
  reserve(work, { id: attemptId, role, agent: attemptId, targetId, task }, 1);
  settle(work, attemptId, 'completed', 2);
  return {
    workId: work.workId, targetId, attemptId, agent: attemptId, role, rawRef,
    verified: true, readOk: true, incomplete: false, count: 0, findings: []
  };
}
