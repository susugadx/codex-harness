import test from 'node:test';
import assert from 'node:assert/strict';
import { observeWorkRecords } from '../scripts/lib/work-observation.mjs';
import { type Review, type Version, fourSource, legacyObservation, project, workId, targetId, prior, role, trial, saved, job,
  projectWork, batch, token, evidence, source, item, record, review } from './helpers/work-evidence-fixture.mts';

test('同じ検査回の別の写しで同じ原文を独立した経路として数えない', () => {
  const report = { workId, targetId, rawRef: 'report', verified: true, readOk: true, findings: [], count: 0 };
  const local = { ...record([]), rawRef: 'round' };
  local.input.reviews = { local: report };
  const other = { rawRef: 'round', input: { targetId, reviews: { cloud: { ...report, head: 'a'.repeat(40) } } } };
  for (const rawRef of ['round ', ' round', '', 42]) {
    assert.throws(() => review({ ...local, rawRef }, { ...other, rawRef }), /conflicting/);
  }
  const incomplete = structuredClone(other);
  incomplete.input.reviews.cloud.rawRef = '';
  assert.equal(fourSource(review(incomplete, local).last).outcome, 'zero');
  assert.equal(review(local, incomplete).last, null);
  const one = record([]);
  one.input.reviews = { ...local.input.reviews, ...other.input.reviews };
  assert.throws(() => review(one), /conflicting/);
  assert.equal(fourSource(review({ input: other.input }, { input: local.input, result: local.result }).last).outcome, 'zero');
  one.input.reviews.cloud = { ...one.input.reviews.cloud, rawRef: 'another' };
  assert.equal(fourSource(review(one).last).outcome, 'zero');
  const qa = { rawRef: 'round', input: { targetId, roles: [{ ...report, role, attemptId: trial.id, agent: 'peer' }] } };
  const original = { ...job, ledger: { ...job.ledger, attempts: [{ ...trial, agent: 'peer' }] } };
  const read = (...reviews: Review[]) => projectWork({ reviews }, original).snapshot.review;
  const projected = projectWork({ reviews: [qa] }, original);
  assert.doesNotMatch(JSON.stringify(projected), /peer/);
  assert.equal(original.ledger.attempts[0].agent, 'peer');
  for (const copy of [other, qa]) {
    assert.throws(() => read(local, copy), /conflicting/);
    assert.throws(() => read(copy, local), /conflicting/);
    const partial = structuredClone(copy);
    const report: { findings?: unknown } = 'roles' in partial.input ? partial.input.roles[0] : partial.input.reviews.cloud;
    delete report.findings;
    assert.throws(() => read(partial, local), /conflicting/);
  }
  for (const mismatch of [{ agent: 'another' }, { attemptId: 'unknown' }, { targetId: prior }]) {
    const copy = structuredClone(qa);
    Object.assign(copy.input.roles[0], mismatch);
    assert.equal(fourSource(read(copy, local).last).outcome, 'zero');
  }
  const unbound = structuredClone(qa);
  const roleCopy: { targetId?: string } = unbound.input.roles[0];
  delete roleCopy.targetId;
  const old = { ...job, ledger: { ...job.ledger, attempts: [{ ...trial, agent: 'peer', targetId: undefined }] } };
  assert.equal(fourSource(projectWork({ reviews: [unbound, local] }, old).snapshot.review.last).outcome, 'zero');
  const supplemented = { ...old, attempts: [{ id: trial.id, targetId }] };
  assert.throws(() => projectWork({ reviews: [qa, local] }, supplemented), /conflicting/);
  assert.equal(projectWork({ reviews: [qa] }, supplemented).snapshot.review.last, null);
  assert.equal(old.ledger.attempts[0].targetId, undefined);
  const resultOnly = { ...record([item(1, 'refute')]), rawRef: 'round' };
  const tracked = { ...report, rawRef: 'private-reference', attemptId: 'trace', count: 1,
    findings: [{ severity: 'P2', cause: 'private-cause' }] };
  assert.equal(fourSource(read({ ...resultOnly, input: { targetId, reviews: { local: tracked } } }).last).outcome, 'justified');
  const cloud = structuredClone(other);
  cloud.input.reviews.cloud.rawRef = 'private-reference';
  assert.throws(() => read(cloud, resultOnly), /conflicting/);
  const carried = item(1, 'fix', true);
  assert.throws(() => read(cloud, { ...record([carried]), rawRef: 'round' }), /conflicting/);
  const history = { rawRef: 'round', input: { targetId, reviews: { previous: [carried.finding] } } };
  const priorResult = { ...record([carried]), rawRef: 'round' };
  assert.equal(read(history, priorResult).last?.carried, 1);
  assert.throws(() => read(history, { ...cloud, result: local.result }), /conflicting/);
  const repeated = structuredClone(cloud);
  repeated.input.reviews.cloud.targetId = prior;
  assert.equal(fourSource(read(repeated, { ...cloud, result: local.result }).last).outcome, 'zero');
  repeated.input.reviews.cloud.head = 'b'.repeat(40);
  assert.throws(() => read(repeated, { ...cloud, result: local.result }), /conflicting/);
  assert.equal(fourSource(read(local, structuredClone(local)).last).outcome, 'zero');
  assert.equal(fourSource(read({ ...other, rawRef: 'earlier' }, local).last).outcome, 'zero');
  const blocked = record([], targetId, true);
  assert.equal(fourSource(read(other, { ...local, result: blocked.result }).last).outcome, 'blocked');
  const stored: unknown = JSON.parse(JSON.stringify(local));
  assert.deepEqual(stored, local);
  Object.assign(local.result.findingSummary, { optional: undefined });
  assert.deepEqual(read(local, stored), read(local));
  const pending = { ...record([item(1, null)], targetId, true), rawRef: 'round' };
  assert.throws(() => read({ ...cloud, result: local.result }, pending), /conflicting/);
  assert.throws(() => read(pending, { ...cloud, result: local.result }), /conflicting/);
  assert.equal(fourSource(read({ ...pending, rawRef: 'previous' }, resultOnly).last).outcome, 'justified');
  assert.equal(read(other, qa).last, null);
});

test('legacy summary zero preserves three separate local dispositions without claiming all sources', () => {
  const legacy = { targetId, decision: { findingSummary: { total: 0 } }, localFindingCount: 3,
    localDecisions: ['defer', 'refute', 'defer'].map((action, i) =>
      ({ number: i + 1, action, confirmed: true, turn: 'local', targetId, status: 'non-blocking' })) };
  const result = review(legacy);
  assert.equal(result.last?.latest, null);
  assert.equal(legacyObservation(result.last).local, 3);
  assert.equal(legacyObservation(result.last).localActions?.defer, 2);
  assert.equal(legacyObservation(result.last).localActions?.refute, 1);
  assert.equal(result.observed, null);
  legacy.localDecisions[0].targetId = prior;
  assert.throws(() => review(legacy), /conflicting/);
});

test('D separates one latest deferral from 26 confirmed fixes without leaking raw findings', () => {
  const items = Array.from({ length: 26 }, (_, i) => item(i + 1, 'fix', true));
  const deferred = item(1, 'defer');
  deferred.finding.rawRef = 'private-new';
  const last = record([...items, deferred]);
  const result = review(last, last);
  assert.equal(result.last?.latest, 1);
  assert.equal(result.last?.carried, 26);
  assert.equal(result.observed?.distinct, 27);
  assert.equal(result.observed?.actions.defer, 1);
  assert.equal(result.observed?.fixedBySource[source], 26);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test('E1 four prior fixes retain identity through pending, carry and finish', () => {
  const old = Array.from({ length: 4 }, (_, i) => item(i + 1, null));
  for (const i of old) i.finding.targetId = prior;
  const pending = record(old, prior, true);
  assert.equal(review(pending).last?.latest, null);
  const confirmed = record(old.map(i => item(i.finding.number, 'fix', true)));
  const result = review(pending, confirmed, confirmed);
  assert.equal(result.last?.latest, 0);
  assert.equal(result.last?.carried, 4);
  assert.equal(result.observed?.distinct, 4);
  assert.equal(result.observed?.actions.fix, 4);
  assert.equal(result.observed?.pending, 0);
  assert.ok(result.observed?.items.every(i => !i.firstSeenCarried));
  confirmed.result.findingSummary.items[0].finding.cause = 'changed';
  assert.throws(() => review(pending, confirmed), /conflicting/);
});

test('actions are counted from resolved decisions only, contradictions stop projection', () => {
  const result = record((['refute', 'accept', 'duplicate', 'defer'] as const).map((a, i) => item(i + 1, a)));
  assert.deepEqual(review(result).observed?.actions, { fix: 0, refute: 1, accept: 1, duplicate: 1, defer: 1 });
  assert.equal(review(record([])).last?.latest, 0);
  assert.equal(review(record([], targetId, true)).observed, null);
  const changes: ((s: typeof result.result.findingSummary) => void)[] = [s => {
    const count = s.bySource[source];
    assert.ok(count !== null);
    s.bySource[source] = count + 1;
  }, s => s.items[0].finding.workId = 'another',
    s => s.items[0].finding.number++, s => s.accepted--, s => s.items[0].resolved = false];
  for (const change of changes) {
    const copy = structuredClone(result);
    change(copy.result.findingSummary);
    assert.throws(() => review(copy), /conflicting/);
  }
});

test('same Cloud origin on the same HEAD is counted once across target rechecks', () => {
  const cloud = (target: string) => {
    const entry = item(1, 'accept');
    entry.finding = { ...entry.finding, source: 'cloud-review', head: 'a'.repeat(40), targetId: target };
    const result = record([entry], target);
    Object.assign(result.result.findingSummary.bySource, { 'cloud-review': 1, 'local-review': 0 });
    return result;
  };
  const a = cloud(prior), b = cloud(targetId);
  assert.equal(review(a, b).observed?.distinct, 1);
  b.result.findingSummary.items[0].finding.head = 'b'.repeat(40);
  assert.throws(() => review(a, b), /conflicting/);
});

test('restored details do not change the original position or hide known contradictions', () => {
  const missing = item(1, null);
  missing.finding.cause = null;
  const pending = record([missing], targetId, true);
  const complete = record([item(1, 'defer')]);
  const projected = review(pending, complete);
  assert.equal(projected.observed?.distinct, 1);
  assert.equal(projected.observed?.actions.defer, 1);
  const changed = structuredClone(complete);
  changed.result.findingSummary.items[0].finding.cause = 'other';
  assert.throws(() => review(complete, pending, changed), /conflicting/);
  const result = projectWork({ versions: [{ targetId: prior }, { targetId }],
    reviews: [complete, { targetId: prior, result: null }] });
  assert.equal(result.snapshot.review.last?.latest, 1);
});

test('same-HEAD pending copies with restored cause remain one unsettled finding', () => {
  const current = item(1, null);
  current.finding = { ...current.finding, source: 'cloud-review', head: 'a'.repeat(40) };
  const old: typeof current = { ...current, carried: true, finding: { ...current.finding, targetId: prior, cause: null } };
  const gate = record([current, old], targetId, true);
  gate.result.findingSummary.bySource[source] = 0;
  const result = review(gate);
  assert.equal(result.observed?.pending, 1);
  assert.equal(fourSource(result.last).outcome, 'blocked');
  assert.equal(result.last?.latest, null);
  assert.equal(result.last?.carried, 0);
  assert.ok(result.issues.some(issue => issue === 'review-position-conflict'));
  assert.equal(result.observed?.items[0].source, null);
  old.finding.cause = 'different';
  const reversed = structuredClone(gate);
  reversed.result.findingSummary.items.reverse();
  const earlier = record([old], targetId, true);
  for (const copy of [gate, reversed]) {
    const pending = review(copy);
    assert.deepEqual(pending, result);
    assert.equal(pending.observed?.items[0].firstSeenCarried, false);
    assert.equal(pending.observed?.items[0].action, null);
    assert.deepEqual(review(copy, structuredClone(copy)), pending);
    assert.equal(review(earlier, copy).observed?.items[0].firstSeenCarried, true);
  }
});

test('unlocated local copies hold conflicting origins while unrelated events remain visible', () => {
  const data = evidence();
  data.versions[0].local = { ...saved, turn: 'local', started: 10 };
  data.turnUsage.records.push(token('local'), token(saved.turn, 'unrelated'));
  const result = projectWork(data, { ...job, inventoryComplete: true });
  assert.ok(result.snapshot.issues.includes('usage-origin-unavailable'));
  assert.equal(result.job.inventoryComplete, false);
  const report = observeWorkRecords(batch(result.job));
  assert.equal(report.usage.observed?.total, 24);
  assert.equal(report.usage.total, null);
  assert.equal(report.usage.observationKeys.length, 1);
});

test('blocked origin collisions remain pending, not attributable to a particular source', () => {
  const local = item(1, null);
  const cloud = item(1, null);
  cloud.finding = { ...cloud.finding, source: 'cloud-review', head: 'b'.repeat(40), severity: 'P1' };
  const gate = record([local, cloud], targetId, true);
  gate.result.findingSummary.bySource[source] = null;
  const { snapshot, job: entry } = projectWork({ ...evidence(), reviews: [gate] });
  assert.ok(snapshot.review.issues.some(issue => issue === 'review-position-conflict'));
  assert.equal(snapshot.review.observed?.pending, 1);
  assert.equal(snapshot.review.observed?.items[0].source, null);
  assert.equal(observeWorkRecords(batch(entry)).usage.observed?.total, 24);
});

test('retrieving a local window before or after its missing copy gives the same single trial', () => {
  const local = { ...saved, turn: 'local', started: 10 };
  const partial = { targetId, local };
  const done = { targetId, local: { ...local, attemptId: 'manual', exit: 0, ended: 50 } };
  const turnUsage = { scope: 'exclusive', complete: true, records: [token('local'), token('local')] };
  const project = (versions: Version[]) => projectWork({ versions, turnUsage });
  const expected = project([done]);
  assert.equal(expected.job.external?.length, 1);
  assert.equal(expected.job.external?.[0].usage?.rows?.length, 1);
  assert.deepEqual(project([partial, done]), expected);
  assert.deepEqual(project([done, partial]), expected);
  assert.equal(observeWorkRecords(batch(expected.job)).usage.observed?.total, 24);
  local.started = 5;
  assert.throws(() => project([partial, done]), /conflicting/);
});

test('repeating a blocked copy alone cannot resolve a position conflict', () => {
  const old = record([item(1, null)], targetId, true);
  const conflict = structuredClone(old);
  conflict.result.findingSummary.items[0].finding.cause = 'other';
  const pending = review(old, conflict);
  assert.equal(pending.observed?.items[0].source, null);
  assert.deepEqual(review(old, conflict, conflict), pending);
});

test('a position corrected by PR-D can be resolved while another item remains pending', () => {
  const old = record([item(1, null)], targetId, true);
  const clash = structuredClone(old);
  clash.result.findingSummary.items[0].finding.cause = 'other';
  const partial = record([item(1, 'refute'), item(2, null)], targetId, true);
  const result = review(old, clash, partial);
  assert.equal(fourSource(result.last).outcome, 'blocked');
  assert.equal(result.observed?.pending, 1);
  assert.equal(result.observed?.actions.refute, 1);
  assert.equal(result.observed?.items[0].source, source);
});

test('a confirmed correction in the original response does not require a saved intermediate gate', () => {
  const corrected = (location: string) => {
    const qa = item(1, 'refute');
    Object.assign(qa.finding, { source: role, attemptId: trial.id, severity: 'major', location, condition: 'case' });
    const entry = record([qa]);
    Object.assign(entry.result.findingSummary.bySource, { [role]: 1, [source]: 0 });
    entry.input.findingDispositions = [{ finding: qa.finding, action: qa.action, status: qa.status }];
    return entry;
  };
  const first = corrected('before'), last = corrected('after');
  const result = review(first, last);
  assert.equal(result.observed?.distinct, 1);
  assert.equal(result.observed?.actions.refute, 1);
  assert.equal(review(first, last, last).observed?.distinct, 1);
});

test('a corrected severity requires the matching confirmed disposition', () => {
  const old = record([item(1, 'refute')]);
  const next = structuredClone(old);
  const row = next.result.findingSummary.items[0];
  row.finding.severity = 'P3';
  assert.throws(() => review(old, next), /conflicting/);
  next.input.findingDispositions = [{ finding: row.finding, action: row.action, status: row.status }];
  assert.equal(review(old, next).observed?.actions.refute, 1);
});

test('legacy local actions preserve confirmed subsets and reject conflicting numbers', () => {
  const action = { number: 2, action: 'defer', confirmed: true, turn: 'local', targetId, status: 'non-blocking' };
  for (const r of [{}, { decision: { findingSummary: { total: 0 } } }, { result: { findingSummary: { total: 0 } } }]) {
    const read = (...localDecisions: (typeof action)[]) =>
      legacyObservation(review({ ...r, targetId, localFindingCount: 3, localDecisions }).last);
    assert.equal(read(action).local, 3);
    assert.equal(read(action).localActions?.defer, 1);
    assert.equal(read(action).localUnconfirmed, 2);
    assert.equal(read().localActions, null);
    assert.throws(() => read(action, action), /conflicting/);
    assert.throws(() => read({ ...action, number: 4 }), /conflicting/);
  }
});

test('copies of the same receipt within an inspection cannot reopen an earlier pending decision', () => {
  const pending = record([item(1, null)], targetId, true);
  const closed = record([item(1, 'defer')]);
  const clone = structuredClone(pending);
  const read = (...reviews: Review[]) => projectWork({ versions: [{ targetId }], reviews }).snapshot.review;
  assert.deepEqual(read(pending, closed, clone), read(pending, closed));
  assert.equal(fourSource(read(closed, { targetId, result: null }, closed).last).outcome, 'justified');
  clone.input.outstanding = ['new check'];
  assert.equal(read(pending, closed, clone).observed?.pending, 1);
});
