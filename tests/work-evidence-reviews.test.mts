import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../scripts/lib/target.mjs';
import { type Review, fourSource, legacyObservation, workId, targetId, prior, trial, saved, job, projectWork, evidence, item, record, review } from './helpers/work-evidence-fixture.mts';

function resolvedFinding() {
  const pending = item(1, null);
  pending.finding.targetId = prior;
  const first = record([pending], prior, true);
  const second = record([item(1, 'fix', true)]);
  return { first, second };
}

test('saved finish projects its own target even with prior test history', () => {
  const current = record([]);
  const tests = [{ targetId: prior, exit: 1 }, { targetId, exit: 0 }];
  current.input.tests = tests;
  assert.equal(review(current).last?.latest, 0);
  assert.equal(review({ targetId, tests, decision: { findingSummary: { total: 0 } } }).last?.format, 'legacy');
  assert.throws(() => review({ tests, result: current.result }), /conflicting/);
  assert.throws(() => review({ ...current, targetId: prior }), /conflicting/);
});

test('an acceptance cannot silently inherit pre-acceptance quality from an older target', () => {
  const { quality, acceptance } = evidence();
  const stored = projectWork({ quality }).job;
  assert.throws(() => projectWork({ acceptance: { ...acceptance, acceptedTarget: prior } }, stored), /conflicting/);
  assert.throws(() => projectWork({ acceptance, quality: { workId, targetId } }, stored), /conflicting/);
  assert.equal(projectWork({ acceptance, quality }, stored).job.quality?.regressions, 1);
  for (const acceptedAt of [undefined, null]) {
    const undated = { ...stored, acceptedAt, acceptedTarget: targetId };
    assert.throws(() => projectWork({ acceptance }, undated), /conflicting/);
    assert.throws(() => projectWork({ acceptance, quality: { ...quality, reopened: null } }, undated), /conflicting/);
    const dated = projectWork({ acceptance, quality }, undated).job;
    assert.deepEqual(projectWork({ acceptance }, dated).job.quality, dated.quality);
  }
});

test('a missing last review preserves known history without attributing it to the newer version', () => {
  const old = item(1, 'refute');
  old.finding.targetId = prior;
  const reviews = [record([old], prior)];
  const { review } = projectWork({ versions: [{ targetId: prior }, { targetId }], reviews }).snapshot;
  assert.equal(review.last, null);
  assert.equal(review.lastAvailable?.latest, 1);
  assert.equal(review.observed?.actions.refute, 1);
  assert.ok(review.issues.includes('review-unavailable'));
  assert.throws(() => projectWork({ versions: [{ targetId }], reviews }), /conflicting/);
});

test('explicit missing reviews and absent records keep the same last available evidence', () => {
  const versions = [{ targetId: prior }, { targetId }];
  const missing = { input: { targetId }, result: { status: '未完了・判断待ち' } };
  for (const old of [record([], prior), { targetId: prior, localFindingCount: 3,
    decision: { findingSummary: { total: 0 } } }]) {
    const read = (reviews: Review[]) => projectWork({ versions, reviews }).snapshot.review;
    const expected = read([old]);
    assert.equal(expected.last, null);
    assert.ok(expected.lastAvailable);
    assert.deepEqual(read([old, missing, missing]), expected);
    assert.throws(() => read([old, { ...missing, workId: 'other' }]), /conflicting/);
    const recovered = read([old, missing, record([])]);
    assert.equal(recovered.last?.latest, 0);
    assert.equal(recovered.lastAvailable, undefined);
  }
});

test('a blocked finish can identify findings even when only old tests were available', () => {
  const blocked = record([item(1, null)], targetId, true);
  blocked.input.tests = [{ targetId: prior }];
  assert.equal(review(blocked).observed?.pending, 1);
  assert.equal(fourSource(review(blocked).last).outcome, 'blocked');
});

test('a zero result cannot be transferred between two different PR heads', () => {
  const entry = record([]);
  entry.input.reviews = { head: 'a'.repeat(40) };
  entry.result.findingSummary.head = entry.input.reviews.head;
  assert.equal(review(entry).last?.latest, 0);
  entry.input.reviews.head = 'b'.repeat(40);
  assert.throws(() => review(entry), /conflicting/);
});

test('older target rechecks do not replace the latest result or undo an explicit missing result', () => {
  const versions = [{ targetId: prior }, { targetId }];
  const read = (...reviews: Review[]) => projectWork({ versions, reviews }).snapshot.review;
  const legacy = (id: string) => ({ targetId: id, localFindingCount: 3, decision: { findingSummary: { total: 0 } } });
  for (const old of [record([], prior), legacy(prior)]) {
    for (const current of [record([]), legacy(targetId), record([item(1, null)], targetId, true)]) {
      const expected = read(old, current);
      assert.deepEqual(read(old, current, old), expected);
      assert.equal(read(current, { targetId, result: null }, old).last, null);
      assert.deepEqual(read(old, { targetId, result: null }, current, old).last, expected.last);
    }
  }
});

test('legacy results with no finding summary retain only confirmed local evidence', () => {
  const entry: { targetId: string; decision: { status: string }; localFindingCount?: number;
    localDecisions?: { targetId: string; number: number; action: string; turn: string; confirmed: boolean; status: string }[] } =
    { targetId, decision: { status: 'unknown' }, localFindingCount: 3 };
  const observed = () => legacyObservation(review(entry).last);
  assert.deepEqual(observed(), { roles: null, local: 3, localActions: null });
  entry.localDecisions = ['refute', 'defer', 'defer'].map((action, i) =>
    ({ targetId, number: i + 1, action, turn: 'session', confirmed: true, status: 'non-blocking' }));
  assert.equal(observed().localActions?.defer, 2);
  delete entry.localFindingCount;
  assert.equal(observed().local, null);
  assert.equal(observed().localActions?.refute, 1);
  assert.equal(review(entry).observed, null);
  entry.localDecisions[1].targetId = prior;
  assert.throws(observed, /conflicting/);
});

test('all saved targets are checked and older copies cannot undo a newer confirmed resolution', () => {
  const { first, second: last } = resolvedFinding();
  const versions = [{ targetId: prior }, { targetId }];
  const read = (reviews: Review[]) => projectWork({ versions, reviews }).snapshot.review;
  const result = read([first, last]);
  assert.equal(result.observed?.actions.fix, 1);
  for (const order of [[last, first], [first, last, structuredClone(first)]]) {
    assert.deepEqual(read(order), result);
    assert.throws(() => projectWork({ versions: [{ targetId }], reviews: order }), /conflicting/);
  }
});

test('returning to a previous target preserves inspection order without assuming a missing result', () => {
  const { first, second } = resolvedFinding();
  const versions = [{ targetId: prior }, { targetId }, { targetId: prior }];
  const read = (...reviews: Review[]) => projectWork({ versions, reviews }).snapshot;
  const expected = read(first, second);
  assert.equal(expected.formalVersions, 2);
  assert.equal(expected.review.last, null);
  assert.equal(fourSource(expected.review.lastAvailable).outcome, 'justified');
  assert.equal(expected.review.observed?.actions.fix, 1);
  assert.deepEqual(read(first, second, { targetId: prior, result: null }), expected);
  assert.equal(read(first).review.last, null);
  const latest = record([], prior);
  assert.equal(fourSource(read(first, second, latest).review.last).outcome, 'zero');
  assert.equal(fourSource(read(first, { targetId, result: null }, latest).review.last).outcome, 'zero');
  assert.equal(read(first, second, first).review.observed?.pending, 1);
  assert.deepEqual(read(first, second, latest, second), read(first, second, latest));
});

test('reloading the same missing review preserves the confirmed review until a new inspection', () => {
  const known = record([]);
  for (const missing of [
    null,
    { result: null, rawRef: 'earlier' },
    { targetId, result: null, rawRef: 'earlier' },
    { targetId, result: { status: 'unknown' }, rawRef: 'earlier' },
  ]) {
    const next = { ...missing, result: missing?.result ?? null, rawRef: 'later' };
    const first = review(missing, known);
    assert.equal(first.last?.latest, 0);
    assert.deepEqual(review(missing, known, structuredClone(missing)), first);
    assert.equal(review(missing, known, next).last, null);
    assert.equal(review(missing, known, next, known).last?.latest, 0);
  }
});

test('a late copy of the second visit does not move the first sighting before its original report', () => {
  const versions = [targetId, prior, targetId, sha256('end')].map(targetId => ({ targetId }));
  const first = item(1, null);
  first.finding.targetId = prior;
  const fixed = record([item(1, 'fix', true)]);
  const list = [record([]), record([first], prior, true), fixed, record([], versions[3].targetId)];
  const read = () => projectWork({ versions, reviews: list }).snapshot.review;
  const expected = read();
  assert.equal(expected.observed?.items[0].firstSeenCarried, false);
  list.push(structuredClone(fixed));
  assert.deepEqual(read(), expected);
});

test('a failed review retrieval cannot inherit an old target from leftover tests', () => {
  const versions = [{ targetId: prior }, { targetId }];
  const oldTests = [{ targetId: prior }];
  for (const missing of [{ result: null, tests: oldTests }, { input: { tests: oldTests }, result: {} }]) {
    const read = () => projectWork({ versions, reviews: [record([]), missing] }).snapshot.review;
    assert.equal(read().last, null);
    assert.equal(fourSource(read().lastAvailable).outcome, 'zero');
    Object.assign(missing, { targetId: prior });
    assert.equal(fourSource(read().last).outcome, 'zero');
  }
});

test('the stored JSON receipt and in-memory finish record share one inspection position', () => {
  const pending = record([item(1, null)], targetId, true);
  pending.input.work.attempts = [{ ...trial, progress: undefined }];
  const confirmed = record([item(1, 'defer')]);
  const stored: unknown = JSON.parse(JSON.stringify(pending));
  assert.deepEqual(stored, { ...pending, input: { ...pending.input, work: { workId, attempts: [trial] } } });
  for (const [first, copy] of [[pending, stored], [stored, pending]]) {
    const expected = review(first, confirmed);
    assert.deepEqual(review(first, confirmed, copy), expected);
    assert.equal(expected.observed?.actions.defer, 1);
    assert.equal(review(first, confirmed, { ...copy, rawRef: 'different' }).observed?.pending, 1);
  }
});
