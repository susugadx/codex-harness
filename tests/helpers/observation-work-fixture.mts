import { sha256 } from '../../scripts/lib/target.mjs';
import type { Job } from './work-evidence-fixture.mts';

interface SampleJob extends Omit<Job, 'ledger'> {
  ledger: {
    workId: string; start: number; reviewMode?: unknown; privateNote: string;
    attempts: { id: string; role: string; kind?: string | null; state: string;
      started: number; ended: number; targetId: string }[];
  };
  attempts: NonNullable<Job['attempts']>;
}

export const project = sha256('project');
export const targetId = sha256('target');
export const batch = { schemaVersion: 1, scopeId: sha256('scope'), inventoryComplete: true, period: { start: 10, end: 60 } };

export function job(workId: string, marker: { reviewMode?: unknown } = {}, start = 10): SampleJob {
  return {
    project, workId, inventoryComplete: true, category: 'harness', difficulty: 'shared-contract',
    ledger: { workId, ...marker, start, privateNote: 'private-note', attempts: [
      { id: 'lead', role: 'parent', kind: 'initial', state: 'completed', started: start, ended: start + 20, targetId }
    ] },
    acceptedAt: start + 21, acceptedTarget: targetId,
    attempts: [{ id: 'lead', verified: true, model: 'gpt-6.2-sol', effort: 'high', speed: 'standard',
      modelEvidence: sha256(workId), usage: { scope: 'exclusive', source: 'codex-turn', mode: 'events', complete: true,
        rows: [{ id: sha256('event-' + workId), at: start + 1, counts: { input: 12, output: 3 } }] } }],
  };
}
