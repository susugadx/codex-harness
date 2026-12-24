import assert from 'node:assert/strict';
import { reserve, settle, type LedgerFields } from '../../scripts/lib/work.mjs';
import type { CheckRole } from '../../scripts/lib/work-trials.mjs';

interface ReviewReferences {
  workId: string; targetId: string; head: string;
  localRef: string; cloudRef: string; mappingEvidence: string; ciEvidence: string;
}

interface CleanReport {
  workId: string; targetId: string; rawRef: string;
  verified: true; readOk: true; count: 0; findings: [];
}
interface CleanReviews {
  head: string;
  mapping: { targetId: string; head: string; evidence: string };
  local: CleanReport & { complete: true; model: 'gpt-6.2-sol'; effort: 'low'; fullInput: true; exit: 0 };
  cloud: CleanReport & { complete: true; head: string; thorough: true; settingRef: string };
  ci: { head: string; passed: true; evidence: string };
  previous: [];
}
export type CompletedRole<R extends CheckRole> = CleanReport & {
  attemptId: string; agent: string; role: R; incomplete: false;
};

// 正常な原文の準備だけを共用する。検査の欠落・不正・処置と期待結果は各試験で指定する。
export function externalReviews({ workId, targetId, head, localRef, cloudRef, mappingEvidence, ciEvidence }: ReviewReferences): CleanReviews {
  const report = { workId, targetId, verified: true, readOk: true, complete: true, count: 0 } as const;
  return {
    head, mapping: { targetId, head, evidence: mappingEvidence },
    local: { ...report, rawRef: localRef, findings: [], model: 'gpt-6.2-sol', effort: 'low', fullInput: true, exit: 0 },
    cloud: { ...report, rawRef: cloudRef, findings: [], head, thorough: true, settingRef: 'settings' },
    ci: { head, passed: true, evidence: ciEvidence },
    previous: []
  };
}

export function completedRole<R extends CheckRole>({ work, targetId }: { work: LedgerFields; targetId: string },
  role: R, attemptId: string, rawRef: string, task?: string): CompletedRole<R> {
  assert.ok(typeof work.workId === 'string');
  reserve(work, { id: attemptId, role, agent: attemptId, targetId, task }, 1);
  settle(work, attemptId, 'completed', 2);
  return {
    workId: work.workId, targetId, attemptId, agent: attemptId, role, rawRef,
    verified: true, readOk: true, incomplete: false, count: 0, findings: []
  };
}
