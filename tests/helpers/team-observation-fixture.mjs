import { createHash } from 'node:crypto';
import { newWork, reserve, settle } from '../../scripts/lib/work.mjs';

const key = text => createHash('sha256').update(text).digest('hex');
const supportTarget = key('fixed-target');
const window = { start: 100, end: 200 };
const counts = (input, cachedInput, output) => ({ input, cachedInput, output, reasoning: null });

function makeRecord(id = 'job-one', input = 100, output = 20, arm = 'A') {
  const work = newWork(id, {}, 100);
  reserve(work, { id: 'parent', role: 'parent', agent: 'team-lead' }, 105);
  settle(work, 'parent', 'completed', 140);
  return { project: key('project-example'), work, measurement: {
    inventoryComplete: true, category: 'product', difficulty: 'bounded', arm,
    acceptedAt: 145, acceptedTarget: supportTarget, match: key(id + '-match'),
    interventions: 0, transcriptions: 0,
    quality: { requiredChecks: 'passed', followupMs: 1000, regressions: 0, reopened: 0,
      incorrectDecisions: 0, severity: 'none' },
    attempts: [{ id: 'parent', verified: true, modelEvidence: key(id + '-turn'),
      model: 'gpt-6.2-sol', effort: arm === 'A' ? 'xhigh' : 'high', speed: 'standard',
      targetId: supportTarget, activeMs: 20, waitingMs: 15,
      usage: { source: 'codex-turn', scope: 'exclusive', mode: 'events', complete: true,
        rows: [{ id: key(id + '-usage'), at: 130, counts: counts(input, Math.floor(input * 0.8), output) }] } }],
  } };
}

function addFailure(record) {
  reserve(record.work, { id: 'worker-try', role: 'worker', agent: 'failed-worker' }, 110);
  settle(record.work, 'worker-try', 'failed', 135);
  record.measurement.attempts.push({
    id: 'worker-try', parent: 'parent', rework: 'reinvestigation', targetId: supportTarget,
    usage: { source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true,
      rows: [{ id: key(record.work.workId + '-worker-usage'), at: 125, counts: counts(20, 0, 10) }] },
  });
}

const input = (records, period = window) => ({ schemaVersion: 1, scopeId: key('all-team'), period, inventoryComplete: true, records });

const plan = { base: 'A', candidate: 'B', minPairs: 2, followupMs: 1000 };
const comparisonInput = (records, comparison) => ({ ...input(records), comparison });

function matched() {
  const pairs = [
    makeRecord('a-1', 80, 20), makeRecord('b-1', 56, 14, 'B'),
    makeRecord('a-2', 80, 20), makeRecord('b-2', 56, 14, 'B'),
  ];
  pairs[1].measurement.match = pairs[0].measurement.match;
  for (const record of pairs.slice(2)) record.measurement.match = key('match-two');
  return pairs;
}

function operational(id, inputTokens, outputTokens) {
  const record = makeRecord(id, inputTokens, outputTokens);
  delete record.measurement.arm;
  delete record.measurement.match;
  record.measurement.acceptedTarget = key('target-' + id);
  record.measurement.attempts[0].targetId = record.measurement.acceptedTarget;
  return record;
}

export { key, supportTarget, window, counts, makeRecord, addFailure, input, plan, comparisonInput, matched, operational };
