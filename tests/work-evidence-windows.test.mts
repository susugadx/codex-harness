import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../scripts/lib/target.mjs';
import { observeWorkRecords } from '../scripts/lib/work-observation.mjs';
import { projectWorkBatch } from '../scripts/lib/work-evidence.mjs';
import { type Turn, type Usage, type Coverage, storedJob, project, workId, targetId, saved, job, projectWork, batch, token, evidence, source, review } from './helpers/work-evidence-fixture.mts';

const responseRows = () => [{ id: sha256('private-response'), at: 20, counts: { input: 20, output: 4 } }];

function openEvents(rows: ReturnType<typeof responseRows>, complete: boolean) {
  const usage: Usage = { source: 'codex-turn', mode: 'events', scope: 'exclusive', complete, rows };
  const local = { ...saved, attemptId: 'manual', exit: 0, started: 10, ended: 30 };
  const external = { id: local.attemptId, role: source, state: 'running', targetId, started: 10, usage };
  const original = { ...job, ledger: { ...job.ledger, attempts: [] }, inventoryComplete: true, external: [external] };
  return { original, usage, local };
}

test('unavailable local intervals do not discard other confirmed usage', () => {
  for (const window of [{}, { started: 10 }, { ended: 25 }]) {
    const data = evidence();
    const local: Turn = { ...saved, turn: 'local', ...window };
    data.versions[0].local = local;
    const event = token('local', 'local-response');
    if (window.started) local.responses = { records: [event] };
    else data.turnUsage.records.push(event);
    const projected = projectWork(data);
    assert.ok(projected.snapshot.issues.includes('external-window-unavailable'));
    assert.equal(projected.job.external, undefined);
    const complete = { ...batch(job), inventoryComplete: true };
    const input = projectWorkBatch(complete, [{ job, checked: { ...data, workId, project, verified: true } }]).input;
    assert.equal(observeWorkRecords(input).stages['local-review'].elapsedInPeriodMs, null);
    assert.equal(complete.inventoryComplete, true);
    assert.equal(observeWorkRecords(batch(projected.job)).usage.observed?.total, 24);
    assert.equal(projectWork(data, { ...job, inventoryComplete: true }).job.inventoryComplete, false);
    event.payload.thread_id = 'other';
    assert.throws(() => projectWork(data), /conflicting/);
  }
});

test('calendar dates cannot overflow into the next observation period', () => {
  const data = evidence();
  const at = (timestamp: string) => {
    for (const event of data.turnUsage.records) event.timestamp = timestamp;
    return projectWork(data).job.attempts?.[0].usage?.rows?.[0]?.at;
  };
  assert.equal(at('2028-02-29T08:30:00.123+09:00'), Date.parse('2028-02-28T23:30:00.123Z'));
  assert.throws(() => at('2027-02-29T00:00:00Z'), /conflicting/);
  assert.throws(() => at('2028-02-29T24:00:00Z'), /conflicting/);
});

test('open local trials retain existing partial coverage and its exact cutoff', () => {
  const local: Turn = { ...saved, turn: 'local', attemptId: 'manual', started: 10 };
  for (const complete of [true, false]) {
    const usage = { source: 'codex-turn', mode: 'events', scope: 'exclusive', complete, completeThrough: 30,
      rows: [{ id: sha256('x'), at: 20, counts: { input: 10, output: 2 } }] };
    const original = { ...job, ledger: { workId, start: 1, attempts: [] }, inventoryComplete: true,
      external: [{ id: 'manual', role: source, state: 'running', targetId, started: 10, observedThrough: 30, usage }] };
    const checked = { project, workId, verified: true, versions: [{ targetId, local }] };
    const period = { start: 10, end: 30 };
    const params = { ...batch(original), inventoryComplete: true, period };
    const { input } = projectWorkBatch(params, [{ job: original, checked }]);
    const observed = observeWorkRecords(input);
    assert.deepEqual(observed.usage, observeWorkRecords(params).usage);
    assert.equal(observed.usage.observed?.total, 12);
    assert.equal(observed.usage.total?.total ?? null, complete ? 12 : null);
    assert.equal(observeWorkRecords({ ...input, period: { ...period, end: 32 } }).usage.total, null);
  }
});

test('known endpoints before work start are invalid even without the other endpoint', () => {
  for (const window of [{ started: 0 }, { ended: 0 }, { started: 0, ended: 20 }])
    assert.throws(() => projectWork({ versions: [{ targetId, local: { ...saved, ...window } }] }), /conflicting/);
});

test('completion alone cannot upgrade legacy open event coverage, even for empty rows', () => {
  for (const rows of [[], [{ id: sha256('x'), at: 20, counts: { input: 10, output: 2 } }]]) {
    const { original, usage, local } = openEvents(rows, true);
    const complete = () => projectWork({ versions: [{ targetId, local }] }, original).job;
    const measure = () => observeWorkRecords({ ...batch(complete()), inventoryComplete: true }).usage;
    assert.equal(complete().external?.[0].state, 'completed');
    assert.equal(measure().total, null);
    assert.equal(usage.complete, true);
    usage.completeThrough = 30;
    assert.equal(measure().total?.total, rows.length * 12);
  }
});

test('old open events and fresh verified coverage stay distinct across all three inputs', () => {
  const { original: jobWith, local } = openEvents(responseRows(), true);
  const turnUsage = evidence().turnUsage;
  for (const data of [
    { versions: [{ targetId, local: { ...local, responses: turnUsage } }] },
    { versions: [{ targetId, local }], turnUsage },
    { versions: [{ targetId, local }], responses: [{ ...local, ...turnUsage, workId }] },
  ]) {
    const result = projectWork(data, jobWith);
    assert.equal(observeWorkRecords({ ...batch(result.job), inventoryComplete: true }).usage.total?.total, 24);
    assert.deepEqual(projectWork(data, storedJob(result.job)), result);
  }
});

test('known elapsed time is preserved for open local trials even without any usage', () => {
  const local: Turn = { ...saved, attemptId: 'manual' };
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10, observedThrough: 60 };
  const original = { ...job, inventoryComplete: true, external: [external] };
  const params = { ...batch(original), period: { start: 30, end: 50 }, inventoryComplete: true };
  const checked = { project, workId, verified: true, versions: [{ targetId, local }] };
  const { input } = projectWorkBatch(params, [{ job: original, checked }]);
  const report = observeWorkRecords(input);
  assert.equal(report.stages[source].elapsedInPeriodMs, 20);
  assert.equal(report.usage.total, null);
});

test('terminal local trials keep their outcome when a matching turn provides usage', () => {
  for (const state of ['completed', 'failed', 'stopped']) {
    const external = { id: 'manual', role: source, state, targetId, started: 10, ended: 30 };
    const local: Turn = { ...saved, attemptId: 'manual' };
    const read = () => projectWork({ versions: [{ targetId, local }], turnUsage: evidence().turnUsage },
      { ...job, external: [external] });
    assert.equal(read().job.external?.[0].state, state);
    assert.equal(observeWorkRecords(batch(read().job)).usage.observed?.total, 24);
    local.state = state;
    assert.equal(read().job.external?.[0].state, state);
    local.state = state === 'failed' ? 'completed' : 'failed';
    assert.throws(read, /conflicting/);
  }
});

test('local end timestamps alone cannot confirm acceptance and nonzero exits remain failures', () => {
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10 };
  for (const old of [[], [external]]) {
    const original = { ...job, ledger: { ...job.ledger, attempts: [] }, external: old };
    const local: Turn = { ...saved, attemptId: 'manual', started: 10, ended: 30 };
    const read = () => projectWork({ versions: [{ targetId, local }], acceptance: evidence().acceptance }, original);
    const report = () => observeWorkRecords(batch(read().job));
    const repeated = projectWork({ versions: [{ targetId, local }, { targetId, local }],
      acceptance: evidence().acceptance }, original);
    assert.deepEqual(repeated, read());
    assert.equal(report().works[0].outcome, 'acceptance-unconfirmed');
    assert.ok(read().snapshot.issues.includes('external-outcome-unavailable'));
    local.exit = 1;
    assert.equal(report().stages[source].failed, 1);
    assert.equal(report().works[0].outcome, 'acceptance-unconfirmed');
    local.state = 'completed';
    assert.throws(read, /conflicting/);
    local.exit = 0;
    assert.equal(report().works[0].outcome, 'accepted');
  }
});

test('old cumulative intervals still constrain overlapping claims with no elapsed time observation', () => {
  const counter = (from: number, to: number) => ({ source: 'codex-counter', mode: 'cumulative', scope: 'exclusive', complete: true,
    rows: [{ id: sha256(String(from)), from, to, sameGeneration: true,
      before: { input: 0, output: 0 }, after: { input: 10, output: 2 } }] });
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10, usage: counter(10, 30) };
  const original = { ...job, external: [external], attempts: [{ id: 'qa', usage: counter(15, 25) }] };
  const local: Turn = { ...saved, attemptId: 'manual', started: 10 };
  const read = () => observeWorkRecords(batch(projectWork({ versions: [{ targetId, local }] }, original).job));
  const frames = projectWorkBatch({ inventoryComplete: true, comparison: { inventoryComplete: true } },
    [{ job: { ...original, inventoryComplete: true }, checked: { verified: true, project, workId, versions: [{ targetId, local }] } }]);
  assert.ok(frames.snapshots[0].issues.includes('external-window-unavailable'));
  assert.equal(frames.input.jobs[0].inventoryComplete, false);
  assert.equal(frames.input.inventoryComplete, false);
  assert.equal(frames.input.comparison?.inventoryComplete, false);
  assert.ok(read().usage.reasons.includes('overlap'));
  assert.equal(read().usage.observed, null);
  original.attempts[0].usage = counter(40, 50);
  assert.deepEqual(read().usage.observed, observeWorkRecords(batch(original)).usage.observed);
});

test('new full verification supplements identical old rows without merging different sources or cutoffs', () => {
  const { original, usage, local } = openEvents(responseRows(), false);
  const read = (turnUsage?: Coverage) => projectWork({ versions: [{ targetId, local }], turnUsage }, original).job;
  const turnUsage = evidence().turnUsage;
  assert.equal(read().external?.[0].usage?.complete, false);
  assert.equal(observeWorkRecords({ ...batch(read(turnUsage)), inventoryComplete: true }).usage.total?.total, 24);
  assert.equal(usage.complete, false);
  for (const change of [{ completeThrough: 30 }, { scope: 'unknown' }, { records: [token(saved.turn, 'changed')] }])
    assert.throws(() => read({ ...turnUsage, ...change }), /conflicting/);
});

test('a new partial copy does not conflict with missing coverage in the old open event list', () => {
  const { original, usage, local } = openEvents(responseRows(), true);
  const data = { versions: [{ targetId, local }], turnUsage: { ...evidence().turnUsage, complete: false } };
  const projected = projectWork(data, original);
  const report = observeWorkRecords({ ...batch(projected.job), inventoryComplete: true });
  assert.equal(report.usage.observed?.total, 24);
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.byModel[saved.model].observed?.total, 24);
  assert.deepEqual(projectWork(data, projected.job), projected);
  assert.equal(usage.complete, true);
});

test('a successful process with incomplete review keeps the usage and the inspection diagnostic', () => {
  const local: Turn = { ...saved, started: 10, ended: 30, exit: 0, readOk: true, complete: false };
  const result = projectWork({ versions: [{ targetId, local }], turnUsage: evidence().turnUsage });
  assert.ok(result.snapshot.issues.includes('inspection-incomplete'));
  assert.equal(observeWorkRecords(batch(result.job)).usage.observed?.total, 24);
});

test('a known end still bounds local usage if the terminal outcome was not collected', () => {
  const local: Turn = { ...saved, attemptId: 'manual', started: 10, ended: 30 };
  const old = { id: 'manual', role: source, state: 'running', targetId, started: 10, observedThrough: 20 };
  const read = (usage: Usage) => projectWork({ versions: [{ targetId, local }] }, { ...job, external: [{ ...old, usage }] });
  const counter = (to: number) => ({ mode: 'cumulative', source: 'codex-counter', scope: 'exclusive', complete: true,
    rows: [{ id: sha256('meter'), from: 10, to, sameGeneration: true,
      before: { input: 0, output: 0 }, after: { input: 10, output: 2 } }] });
  const events = (at: number) => ({ mode: 'events', source: 'codex-turn', scope: 'exclusive', complete: false,
    rows: [{ id: sha256('response'), at, counts: { input: 10, output: 2 } }] });
  for (const usage of [counter(35), events(30), events(35)]) assert.throws(() => read(usage), /conflicting/);
  for (const usage of [counter(30), events(29)])
    assert.ok(read(usage).snapshot.issues.includes('external-outcome-unavailable'));
});

test('partial cumulative readings retain absent endpoints and respect every known boundary', () => {
  const local: Turn = { ...saved, attemptId: 'manual', ended: 30 };
  const usage: Usage = { mode: 'cumulative', source: 'codex-counter', scope: 'exclusive', complete: false };
  const external = [{ id: 'manual', role: source, state: 'running', targetId, started: 10, usage }];
  const read = (row: NonNullable<Usage['rows']>[number]) => {
    usage.rows = [row];
    return observeWorkRecords(batch(projectWork({ versions: [{ targetId, local }] }, { ...job, external }).job));
  };
  const reading = { id: sha256('point'), from: 25, before: { input: 10, output: 2 } };
  assert.deepEqual(read(reading), read({ ...reading, to: null }));
  assert.ok(read(null).usage.reasons.includes('invalid_row'));
  for (const at of [9, 31]) {
    for (const row of [{ ...reading, from: at }, { ...reading, from: at, to: null },
      { id: reading.id, to: at, after: reading.before }]) assert.throws(() => read(row), /conflicting/);
  }
});

test('a single known local boundary distinguishes contradictions from incomplete windows', () => {
  for (const [window, at] of [[{ started: 15 }, 14], [{ ended: 25 }, 26]] as const) {
    const local: Turn = { ...saved, ...window };
    const row = token();
    const read = () => projectWork({ versions: [{ targetId, local }], turnUsage: { records: [row] } });
    assert.ok(read().snapshot.issues.includes('external-window-unavailable'));
    row.timestamp = at;
    assert.throws(read, /conflicting/);
  }
});

test('a known outcome without an end preserves the observed running interval but holds coverage', () => {
  const external = [{ id: 'before', targetId, role: source, state: 'running', started: 10, observedThrough: 25 }];
  const local: Turn = { ...saved, attemptId: 'before' };
  const checked = { verified: true, project, workId, versions: [{ targetId, local }] };
  const header = { ...batch(job), inventoryComplete: true, jobs: [{ ...job, workId: 'prior' }] } as const;
  const read = () => projectWorkBatch(header, [{ job: { ...job, external, inventoryComplete: true }, checked }]);
  const complete = read().input;
  assert.equal(complete.inventoryComplete, true);
  assert.equal(complete.jobs[0].workId, workId);
  checked.versions[0].local = { ...local, ended: 30 };
  const missing = read().input;
  assert.equal(missing.inventoryComplete, false satisfies typeof missing.inventoryComplete);
  assert.equal(missing.jobs[0].workId, workId satisfies typeof missing.jobs[number]['workId']);
  assert.equal(header.inventoryComplete, true);
  assert.equal(header.jobs[0].workId, 'prior');
  assert.ok(read().snapshots[0].issues.includes('external-outcome-unavailable'));
  for (const end of [{ exit: 1 }, { exit: 0 }, { state: 'stopped' }]) {
    checked.versions[0].local = { ...local, ...end };
    const { input, snapshots: [snapshot] } = read();
    assert.equal(input.inventoryComplete, false);
    assert.equal(input.jobs[0].inventoryComplete, false);
    assert.equal(input.jobs[0].external?.[0].observedThrough, 25);
    assert.ok('turns' in snapshot);
    assert.equal(snapshot.turns[0].outcomeWithoutWindow, end.state ?? (end.exit ? 'failed' : 'completed'));
    assert.ok(snapshot.issues.includes('external-window-unavailable'));
    assert.equal(observeWorkRecords(input).stages[source].elapsedInPeriodMs, null);
    checked.versions[0].local.ended = 30;
    assert.equal(read().input.inventoryComplete, true);
  }
});

test('missing local outcome and missing start are reported independently', () => {
  const local: Turn = { ...saved, ended: 30 };
  const read = () => projectWork({ versions: [{ targetId, local }] }).snapshot;
  assert.ok(read().issues.includes('external-outcome-unavailable'));
  assert.ok(read().issues.includes('external-window-unavailable'));
  local.exit = 1;
  assert.ok(!read().issues.includes('external-outcome-unavailable'));
  assert.equal(read().turns[0].outcomeWithoutWindow, 'failed');
  local.started = 10;
  assert.ok(!read().issues.includes('external-window-unavailable'));
});
