import { sha256 } from '../../scripts/lib/target.mjs';

export const project = sha256('project');
export const targetId = sha256('target');
export const batch = { schemaVersion: 1, scopeId: sha256('scope'), inventoryComplete: true, period: { start: 10, end: 60 } };

export function job(workId, marker = {}, start = 10) {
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
