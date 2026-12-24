import type { Counts, UsageRun } from '../scripts/lib/usage-measurement.mjs';
import type { Row, Options } from './helpers/usage-measurement-fixture.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureUsage, prepareUsage } from '../scripts/lib/usage-measurement.mjs';
import { id, c, event, interval, run, cumulativeWindow, scopedWindow, cumulative } from './helpers/usage-measurement-fixture.mts';

test('same origin reimport counts once, failed separate run remains additive', () => {
  const e = event(1, 20, 100, 20);
  const [a, b] = measureUsage([run([e, { ...e, id: e.id.toUpperCase() }]), run([event(2, 30, 20, 10)])], null);
  assert.equal(a.total?.total, 120); assert.equal(a.events, 1);
  assert.equal(b.total?.total, 30); assert.equal(a.total?.total + b.total?.total, 150);
});

test('compatible event copies complete optional subcounts once for their unique owner', () => {
  const original = event(1, 20, 100, 20);
  const withCounts = (counts: Partial<Counts>) => ({ ...original, counts: { input: 100, output: 20, ...counts } });
  const expected = { ...c(100, 20, 15, 3), total: 120 };
  const parent = (rows: Row[]) => run(rows, { scope: 'inclusive' });
  const view = (records: UsageRun[], childIndex: number) => {
    const prepared = prepareUsage(records);
    const daily = prepared.measure({ start: 0, end: 100 });
    assert.deepEqual(prepared.measure(null, records.map(() => 100)), daily);
    for (const row of daily.filter((_, index) => index !== childIndex)) assert.equal(row.observed, null);
    return daily[childIndex];
  };
  for (const [a, b] of [
    [withCounts({ cachedInput: 15 }), withCounts({ reasoning: 3 })],
    [withCounts({ cachedInput: null, reasoning: 3 }), withCounts({ cachedInput: 15, reasoning: null })],
    [withCounts({}), withCounts({ cachedInput: 15, reasoning: 3 })],
  ]) {
    for (const [first, second] of [[a, b], [b, a]]) {
      const upper = { ...second, id: second.id.toUpperCase() };
      for (const row of [view([run([first, upper, first])], 0), view([run([first]), parent([upper])], 0),
        view([parent([upper]), run([first])], 1), view([parent([first]), run([upper]), parent([a, b])], 1)]) {
        assert.deepEqual(row.total, expected);
        assert.deepEqual(row.observed, expected);
        assert.deepEqual(row.originIds, [original.id]);
        assert.equal(row.events, 1);
        assert.deepEqual(row.reasons, []);
      }
    }
  }
  const zeros = view([run([withCounts({}), withCounts({ cachedInput: 0, reasoning: 0 })])], 0);
  assert.deepEqual(zeros.total, { ...c(100, 20), total: 120 });
  const missing = view([run([withCounts({}), withCounts({ cachedInput: null, reasoning: null })])], 0);
  assert.deepEqual(missing.total, { ...c(100, 20, null, null), total: 120 });
  const unrelated = { ...withCounts({ cachedInput: 15, reasoning: 3 }), id: id(2) };
  const separate = view([run([withCounts({})]), parent([unrelated])], 0);
  assert.deepEqual(separate.total, missing.total);
  assert.deepEqual(separate.originIds, [original.id]);
});

test('event completion requires matching core counts, compatible known subcounts and qualified ownership', () => {
  const precise = { ...event(1, 20, 100, 20), counts: c(100, 20, 15, 3) };
  const sparse = { ...precise, counts: { input: 100, output: 20 } };
  const independent = event(2, 25, 4, 2);
  const parent = (rows: Row[], options?: Options) => run(rows, { scope: 'inclusive', ...options });
  const check = (records: UsageRun[]) => {
    const child = measureUsage(records, null)[0];
    assert.deepEqual(child.originIds, [independent.id]);
    assert.equal(child.observed?.total, 6);
    assert.equal(child.total, null);
    assert.ok(child.reasons.includes('conflicting_id'));
  };
  for (const wrong of [
    { ...precise, counts: c(100, 20, 16, 3) }, { ...precise, counts: c(100, 20, 15, 4) },
    { ...precise, counts: c(101, 20, 15, 3) }, { ...precise, counts: c(100, 21, 15, 3) },
    { ...precise, counts: c(null, 20, null, 3) }, { ...precise, counts: c(100, null, 15, null) },
    { ...precise, counts: c(100, 20, 101, 3) }, { ...precise, at: 21 },
  ]) {
    for (const [a, b] of [[wrong, precise], [precise, wrong]]) {
      check([run([a, sparse, b, independent])]);
      check([run([sparse, independent]), parent([a]), parent([b])]);
    }
  }
  for (const owner of [run([precise]), parent([precise], { scope: 'unknown' }),
    parent([precise], { source: 'untrusted' }), parent([precise], { completeThrough: 20 }),
    { ...parent([precise]), started: 21 }]) check([run([sparse, independent]), owner]);
});

test('a single owner can complete optional subcounts of a matched continuous original', () => {
  const key = id(901);
  const whole = { ...interval(1, 110, 130, 10, 30), before: c(10, 5, 2, 1), after: c(30, 15, 8, 4), counterGeneration: key };
  const sparse = { ...whole, before: { input: 10, output: 5 }, after: c(30, 15, null, null) };
  const tail = { ...interval(2, 130, 136, 0, 6), counterGeneration: id(902) };
  const timed = scopedWindow(110, 136);
  const child = (...rows: Row[]) => timed([...rows, tail], 'exclusive');
  const parent = (...rows: Row[]) => timed(rows, 'inclusive');
  const expected = { input: 26, output: 10, cachedInput: 6, reasoning: 3, total: 36 };
  const report = (records: UsageRun[]) => {
    const prepared = prepareUsage(records), daily = prepared.measure({ start: 110, end: 136 });
    assert.deepEqual(prepared.measure(null, records.map(() => 136)), daily);
    const row = daily.find((_, i) => records[i].usage?.scope === 'exclusive');
    assert.ok(row);
    return row;
  };
  const beforeOnly = { ...sparse, before: whole.before }, afterOnly = { ...sparse, after: whole.after };
  for (const [a, b] of [[sparse, whole], [whole, sparse], [beforeOnly, afterOnly], [afterOnly, beforeOnly],
    [beforeOnly, { ...afterOnly, counterGeneration: undefined }]]) {
    for (const records of [[child(a, b, a)], [parent(a), child(b)], [child(a), parent(b)], [parent(a), child(b), parent(b)]]) {
      const row = report(records);
      assert.deepEqual(row.total, expected);
      assert.deepEqual(row.originIds, [whole.id, tail.id]);
      assert.equal(row.events, 2);
    }
  }
  for (const wrong of [{ ...whole, before: c(10, 5, 3, 1) }, { ...whole, after: c(30, 15, 8, 5) },
    { ...whole, before: c(null, 5, 2, 1) }, { ...whole, after: c(30, null, 8, 4) },
    { ...whole, sameGeneration: false }, { ...whole, counterGeneration: id(903) }, { ...whole, to: 129 },
    { ...whole, before: c(10, 5, -1, 1) }]) {
    for (const entries of [[parent(wrong), child(whole, sparse)], [child(sparse), parent(whole, wrong)]]) {
      const row = report(entries);
      assert.deepEqual(row.originIds, [tail.id]);
      assert.ok(row.reasons.includes('conflicting_id'));
    }
  }
  for (const other of [{ ...parent(whole), started: 111 }, timed([whole], 'unknown'),
    { ...parent(whole), usage: { ...parent(whole).usage, source: 'invalid' } }, timed([whole], 'exclusive')]) {
    const row = report([child(sparse), other]);
    assert.deepEqual(row.originIds, [tail.id]);
    assert.ok(row.reasons.includes('conflicting_id'));
  }
  const unrelated = report([child(sparse), parent({ ...whole, id: id(4) })]);
  assert.equal(unrelated.observed?.total, 36);
  assert.equal(unrelated.observed?.cachedInput, null);
  const negative = { ...afterOnly, after: c(30, 15, 1, 4) };
  for (const records of [[child(beforeOnly, negative)], [child(beforeOnly), parent(negative)]]) {
    const row = report(records);
    assert.deepEqual(row.originIds, [tail.id]);
    assert.ok(row.reasons.includes('reset'));
  }
});

test('global origins and conflicting duplicates quarantine every related active run', () => {
  const a = event(1, 20, 100, 20);
  const [first, second] = measureUsage([run([a]), run([{ ...a }], { source: 'approved-record' })], null);
  for (const r of [first, second]) { assert.equal(r.observed, null); assert.equal(r.total, null); assert.ok(r.reasons.includes('conflicting_id')); }
  const [third] = measureUsage([run([a, event(1, 20, 101, 20)])], null);
  assert.equal(third.observed, null); assert.ok(third.reasons.includes('conflicting_id'));
});

test('a sole exclusive owner survives identical inclusive parent records', () => {
  const e = event(1, 20, 100, 20);
  const child = run([e]);
  const parent = run([{ ...e }], { scope: 'inclusive', source: 'approved-record' });
  const [a, b] = measureUsage([child, parent], null);
  assert.equal(a.total?.total, 120); assert.equal(a.observed?.total, 120);
  assert.equal(b.total, null); assert.equal(b.observed, null);
  assert.ok(b.reasons.includes('non_exclusive')); assert.ok(!b.reasons.includes('conflicting_id'));
  // Ownership must also be compared when one execution is outside the period.
  const outside = { ...parent, started: 15, ended: 30 };
  const [current] = measureUsage([child, outside], { start: 0, end: 10 });
  assert.equal(current.total?.total, 0);
});

test('competing, unknown, conflicting or invalid records still quarantine all owners', () => {
  const e = event(1, 20, 100, 20);
  const child = run([e]);
  const otherCases = [run([e]), run([e], { scope: 'unknown' }),
    run([event(1, 20, 101, 20)], { scope: 'inclusive' }),
    run([e], { scope: 'inclusive', source: 'untrusted' })];
  for (const other of otherCases) {
    const [a, b] = measureUsage([child, other], null);
    for (const r of [a, b]) { assert.equal(r.observed, null); assert.equal(r.total, null); assert.ok(r.reasons.includes('conflicting_id')); }
  }
  const outside = { ...run([e]), started: 15, ended: 30 };
  assert.ok(measureUsage([child, outside], { start: 0, end: 10 })[0].reasons.includes('conflicting_id'));
  const badWindow = { ...run([e], { scope: 'inclusive' }), started: 200, ended: 300 };
  assert.ok(measureUsage([child, badWindow], null)[0].reasons.includes('conflicting_id'));
});

test('recognisable origins are collected before payload, mode and run validation', () => {
  const e = event(1, 20, 6, 2);
  const invalidCounts = { ...e, counts: c(6, 2, 7) };
  const baseline = run([e]);
  const others = [
    run([invalidCounts]),
    { ...run([invalidCounts]), started: 200, ended: 300 },
    run([e], { mode: 'invalid' }),
    { ...run([e]), started: 'invalid' },
    run([{ ...e, at: 'invalid' }]),
    run([{ ...e, counts: null }], { scope: 'inclusive' }),
  ];
  for (const other of others) {
    const [r] = measureUsage([baseline, other], { start: 0, end: 100 });
    assert.equal(r.total, null); assert.equal(r.observed, null); assert.ok(r.reasons.includes('conflicting_id'));
  }
  const [same] = measureUsage([run([e, invalidCounts])], null);
  assert.equal(same.total, null); assert.equal(same.observed, null); assert.ok(same.reasons.includes('conflicting_id'));
  const unrelated = { ...invalidCounts, id: id(2) };
  assert.equal(measureUsage([baseline, run([unrelated])], null)[0].total?.total, 8);
  const invalidStart = { ...run([event(2, 20, 6, 2)]), started: 'invalid' };
  assert.equal(measureUsage([baseline, invalidStart], { start: 0, end: 100 })[0].total?.total, 8);
  const [inclusiveChild, inclusiveParent] = measureUsage([baseline, run([e], { scope: 'inclusive' })], null);
  assert.equal(inclusiveChild.total?.total, 8); assert.ok(inclusiveParent.reasons.includes('non_exclusive'));
});

test('inclusive duplicate cannot validate an impossible cumulative subcount delta', () => {
  const row = { id: id(1), from: 0, to: 100, before: c(10, 0, 0), after: c(11, 0, 2), sameGeneration: true };
  const [a, b] = measureUsage([run([row], { mode: 'cumulative' }), run([row], { mode: 'cumulative', scope: 'inclusive' })], null);
  for (const r of [a, b]) { assert.equal(r.observed, null); assert.ok(r.reasons.includes('conflicting_id')); }
});

test('inclusive cumulative endpoint inconsistency invalidates the shared row only', () => {
  const shared = interval(1, 10, 20, 0, 5);
  const parent = (rows: Row[]) => ({ ...run(rows, { mode: 'cumulative', scope: 'inclusive' }), started: 10, ended: 30 });
  const child = { ...run([shared], { mode: 'cumulative' }), started: 10, ended: 20 };
  const good = parent([shared, interval(2, 20, 30, 5, 8)]);
  assert.equal(measureUsage([child, good], { start: 10, end: 20 }, [20, 20])[0].total?.total, 5);
  const bad = parent([shared, interval(3, 20, 30, 0, 8)]);
  for (const period of [null, { start: 10, end: 20 }]) {
    const [result] = measureUsage([child, bad], period, [20, 20]);
    assert.equal(result.total, null); assert.equal(result.observed, null); assert.ok(result.reasons.includes('conflicting_id'));
  }
  // A mismatch at another endpoint does not implicate the shared row.
  const unrelated = parent([shared, interval(4, 22, 25, 0, 1), interval(5, 25, 30, 0, 1)]);
  assert.equal(measureUsage([child, unrelated], { start: 10, end: 20 }, [20, 20])[0].total?.total, 5);
  const badBefore = parent([interval(6, 10, 15, 0, 3), interval(7, 15, 20, 0, 5)]);
  const sharedRight = { ...run([interval(7, 15, 20, 0, 5)], { mode: 'cumulative' }), started: 15, ended: 20 };
  assert.ok(measureUsage([sharedRight, badBefore], { start: 15, end: 20 })[0].reasons.includes('conflicting_id'));
});

test('same-start and same-end snapshot contradictions invalidate the shared owner', () => {
  const shared = interval(1, 120, 160, 0, 8);
  const child = { ...run([shared], { mode: 'cumulative' }), started: 120, ended: 160 };
  const parent = (extra: Row) => ({ ...run([shared, extra], { mode: 'cumulative', scope: 'inclusive' }), started: 120, ended: 160 });
  const cases = [interval(2, 145, 160, 4, 19), interval(3, 120, 155, 4, 7)];
  for (const extra of cases) {
    for (const [period, cutoffs] of [[null, [null, null]], [{ start: 120, end: 140 }, [140, 140]], [{ start: 140, end: 160 }, [160, 160]]] as const) {
      const [r] = measureUsage([child, parent(extra)], period, cutoffs);
      assert.equal(r.observed, null); assert.equal(r.total, null); assert.ok(r.reasons.includes('conflicting_id'));
    }
  }
  // Matching endpoint values do not contradict the shared snapshot. Parent's
  // own overlapping intervals still prevent its result from being counted.
  for (const extra of [interval(4, 145, 160, 4, 8), interval(5, 120, 155, 0, 7)]) {
    const [r, inclusive] = measureUsage([child, parent(extra)], null);
    assert.equal(r.total?.total, 8); assert.ok(inclusive.reasons.includes('overlap'));
  }
});

test('unrelated invalid and reset rows do not invalidate a valid shared origin', () => {
  const shared = interval(1, 120, 160, 0, 8);
  const bridge = interval(2, 160, 170, 8, 9);
  const reset = interval(3, 170, 190, 9, 1, false);
  const child = { ...run([shared], { mode: 'cumulative' }), started: 120, ended: 160 };
  const makeParent = (rows: Row[]) => ({ ...run(rows, { mode: 'cumulative', scope: 'inclusive' }), started: 120, ended: 200 });
  for (const extra of [reset, { ...reset, id: id(4), before: null }, { ...reset, id: id(5), sameGeneration: true, before: c(null, 0) }]) {
    const parent = makeParent([shared, bridge, extra]);
    for (const period of [null, { start: 120, end: 160 }]) {
      const [a, b] = measureUsage([child, parent], period);
      assert.equal(a.total?.total, 8); assert.equal(a.observed?.total, 8);
      assert.equal(b.total, null); assert.equal(b.observed, null); assert.ok(b.reasons.includes('non_exclusive'));
    }
  }
  const invalidShared = makeParent([shared, { ...shared, after: c(8, 0, 9) }]);
  assert.ok(measureUsage([child, invalidShared], null)[0].reasons.includes('conflicting_id'));
  const outsideWindow = { ...makeParent([shared]), ended: 150 };
  assert.ok(measureUsage([child, outsideWindow], null)[0].reasons.includes('conflicting_id'));
});

test('unrelated malformed event does not invalidate a shared event', () => {
  const eventRow = event(1, 20, 6, 2);
  const broken = { ...event(2, 21, 2, 0), counts: c(2, 0, 3) };
  const [child, parent] = measureUsage([run([eventRow]), run([eventRow, broken], { scope: 'inclusive' })], null);
  assert.equal(child.total?.total, 8); assert.ok(parent.reasons.includes('invalid_row')); assert.equal(parent.total, null);
});

test('invalid opposite snapshot still exposes the known shared endpoint', () => {
  const shared = interval(1, 120, 160, 0, 8);
  const child = { ...run([shared], { mode: 'cumulative' }), started: 120, ended: 160 };
  const parent = (extra: Row) => ({ ...run([shared, extra], { mode: 'cumulative', scope: 'inclusive' }), started: 120, ended: 190 });
  const invalid = (n: number, from: number, to: number, before: number, after: number) => ({ ...interval(n, from, to, before, after), after: c(after, 0, after + 1) });
  for (const extra of [invalid(2, 160, 190, 4, 12), invalid(3, 120, 190, 4, 12)]) {
    for (const period of [null, { start: 120, end: 160 }]) {
      const [r] = measureUsage([child, parent(extra)], period);
      assert.equal(r.total, null); assert.equal(r.observed, null); assert.ok(r.reasons.includes('conflicting_id'));
    }
  }
  // A valid shared endpoint still proves consistency when the opposite end is invalid.
  const goodShared = invalid(4, 160, 190, 8, 12);
  assert.equal(measureUsage([child, parent(goodShared)], null)[0].total?.total, 8);
  const invalidShared = { ...interval(5, 160, 190, 8, 12), before: c(8, 0, 9) };
  assert.ok(measureUsage([child, parent(invalidShared)], null)[0].reasons.includes('conflicting_id'));
  const missingShared = { ...interval(6, 160, 190, 8, 12), before: c(null, 0) };
  assert.equal(measureUsage([child, parent(missingShared)], null)[0].total?.total, 8);
  const other = invalid(7, 170, 190, 4, 12);
  assert.equal(measureUsage([child, parent(other)], null)[0].total?.total, 8);
  const prior = { ...interval(8, 120, 150, 0, 5), after: c(5, 0, 6) };
  const conflictingInterior = measureUsage([child, parent(prior)], null)[0];
  assert.equal(conflictingInterior.total, null);
  assert.ok(conflictingInterior.reasons.includes('conflicting_id'));
  const sameEnd = { ...interval(9, 130, 160, 4, 8), before: c(4, 0, 5), after: c(9, 0) };
  assert.ok(measureUsage([child, parent(sameEnd)], null)[0].reasons.includes('conflicting_id'));
});

test('conflicting event IDs retain independent observed rows but never a confirmed total', () => {
  const good = event(1, 10, 6, 2), duplicateA = event(2, 20, 10, 0), duplicateB = event(2, 20, 11, 0);
  const [same] = measureUsage([run([good, duplicateA, duplicateB])], null);
  assert.equal(same.observed?.total, 8); assert.equal(same.events, 1); assert.equal(same.total, null); assert.ok(same.reasons.includes('conflicting_id'));
  const [first, retry] = measureUsage([run([good, duplicateA]), run([duplicateA, event(3, 30, 2, 1)])], null);
  assert.equal(first.observed?.total, 8); assert.equal(retry.observed?.total, 3);
  assert.equal(first.total, null); assert.equal(retry.total, null);
  const [outside] = measureUsage([run([good, duplicateA]), run([duplicateA])], { start: 0, end: 15 });
  assert.equal(outside.observed?.total, 8); assert.equal(outside.total, null);
  const [only] = measureUsage([run([duplicateA]), run([duplicateA])], null);
  assert.equal(only.observed, null);
});

test('rows with invalid or nonexclusive usage metadata never count as observations', () => {
  const exclusive = run([event(2, 20, 3, 2)]);
  for (const options of [{ scope: undefined }, { scope: 'typo' }, { scope: 'inclusive' }, { source: 'typo' }] as const) {
    const [unqualified, qualified] = measureUsage([run([event(1, 20, 5, 4)], options), exclusive], null);
    assert.equal(unqualified.observed, null);
    assert.equal(unqualified.total, null);
    assert.equal(unqualified.events, 0);
    assert.deepEqual(unqualified.originIds, []);
    assert.ok(unqualified.reasons.includes(options.scope === 'inclusive' ? 'non_exclusive' : 'invalid_usage'));
    assert.equal(qualified.total?.total, 5);
    assert.deepEqual(qualified.originIds, [id(2)]);
  }
});

test('shared cumulative owners compare internal points before accepting one exclusive origin', () => {
  const shared = interval(1, 100, 140, 0, 40);
  const point = (n: number, value: number | null) => ({ id: id(n), from: 110, to: null, before: c(value, 0), after: null, sameGeneration: false });
  const timed = scopedWindow(100, 140);
  const evaluate = (value: number | null) => measureUsage([
    timed([shared, point(2, 5)], 'inclusive'),
    timed([shared, point(3, value)], 'inclusive'),
    timed([shared], 'exclusive'),
  ], { start: 100, end: 140 })[2];
  const control = evaluate(5);
  assert.equal(control.total?.total, 40);
  assert.deepEqual(control.originIds, [shared.id]);
  const conflict = evaluate(15);
  assert.equal(conflict.observed, null);
  assert.equal(conflict.total, null);
  assert.deepEqual(conflict.originIds, []);
  assert.ok(conflict.reasons.includes('conflicting_id'));
});

test('overlapping intervals with different origins do not authorize propagation of counter values', () => {
  const early = interval(1, 110, 130, 0, 10);
  const later = interval(2, 150, 180, 50, 80);
  const bridge = interval(3, 125, 155, 7, 55);
  const peerInterval = interval(4, 120, 170, 5, 60);
  const peerPoint = { id: id(5), from: 165, to: null, before: c(45, 0), after: null, sameGeneration: false };
  const timed = scopedWindow(100, 200);
  const evaluate = (parentBridge: Row[], competing: UsageRun[]) => measureUsage([
    timed([early, later, ...parentBridge], 'inclusive'),
    timed([early, peerInterval, peerPoint], 'inclusive'),
    timed([later], 'exclusive'),
    ...competing,
  ], { start: 150, end: 180 })[2];
  assert.equal(evaluate([], []).total?.total, 30);
  assert.equal(evaluate([bridge], []).total?.total, 30);
  const reset = interval(6, 132, 144, 100, 5, false);
  assert.equal(evaluate([bridge, reset], []).total?.total, 30);
  const colliding = timed([interval(3, 185, 195, 80, 90)], 'exclusive');
  const detached = evaluate([bridge], [colliding]);
  assert.equal(detached.total?.total, 30);
  assert.deepEqual(detached.originIds, [later.id]);
});

test('conflicting copies retain their shared endpoint and withhold both dependent increments', () => {
  const left = interval(1, 100, 120, 0, 20), right = interval(2, 120, 140, 25, 45);
  const tail = { ...interval(3, 145, 151, 0, 6), counterGeneration: id(903) };
  const point = (value: number | null, key?: string | null) => ({ id: id(4), from: 120, before: c(value, 0), counterGeneration: key });
  const timed = cumulativeWindow(100, 155);
  const evaluate = (first: Row, later: Row, initial: Row, last: Row) =>
    prepareUsage([timed([first, initial]), timed([later, last, tail])]);
  const original = evaluate(left, right, point(20), point(25));
  const period = { start: 100, end: 152 };
  for (const rows of [original.measure(period), original.measure(null, [152, 152]), original.measure(period)]) {
    assert.equal(rows[0].observed, null);
    assert.deepEqual(rows[0].originIds, []);
    assert.equal(rows[1].observed?.total, 6);
    assert.deepEqual(rows[1].originIds, [tail.id]);
  }
  const aligned = evaluate(left, interval(2, 120, 140, 20, 40), point(20), point(20)).measure(period);
  assert.deepEqual(aligned.map(row => row.observed?.total), [20, 26]);
  const reset = evaluate({ ...left, counterGeneration: id(901) }, { ...right, counterGeneration: id(902) },
    point(20, id(901)), { ...point(25, id(902)), id: id(5) }).measure(period);
  assert.deepEqual(reset.map(row => row.observed?.total), [20, 26]);
  const unlabelled = evaluate({ ...left, counterGeneration: id(901) }, { ...right, counterGeneration: id(902) },
    point(20), point(25)).measure(period);
  assert.deepEqual(unlabelled.map(row => row.observed?.total), [20, 26]);
});

test('a shared point can compare touching edges without certifying other ranges', () => {
  const key = id(901), other = id(902);
  const left = interval(1, 110, 120, 0, 20), right = interval(2, 120, 140, 25, 45);
  const tail = { ...interval(3, 170, 176, 0, 6), counterGeneration: other };
  const point = { id: id(4), from: 120, before: { output: 0 } };
  const timed = cumulativeWindow(100, 180);
  const report = (first: Row, next: Row, copy: Row, extra: Row = tail) => {
    const prepared = prepareUsage([timed([first, point]), timed([next, copy]), timed([extra])]);
    const day = prepared.measure({ start: 105, end: 178 });
    assert.deepEqual(prepared.measure(null, [178, 178, 178]), day);
    return day.map(row => row.originIds);
  };
  for (const generation of [undefined, key]) {
    const later = { ...right, counterGeneration: generation };
    assert.deepEqual(report(left, later, point), [[], [], [tail.id]]);
    assert.deepEqual(report(left, { ...later, before: c(20, 0) }, point), [[left.id], [right.id], [tail.id]]);
    assert.deepEqual(report(left, later, { ...point, id: id(5) }), [[left.id], [right.id], [tail.id]]);
  }
  assert.deepEqual(report({ ...left, counterGeneration: other }, { ...right, counterGeneration: key }, point,
    { ...tail, counterGeneration: id(903) }), [[left.id], [right.id], [tail.id]]);
  const known = { ...left, after: c(20, 0, 15) };
  const sparse = { ...right, before: c(20, 0, null), after: c(30, 0, 4), counterGeneration: key };
  const separate = { ...interval(6, 150, 160, 30, 40), before: c(30, 0, 4), after: c(40, 0, 5), counterGeneration: key };
  assert.deepEqual(report(known, sparse, point, separate), [[left.id], [], [separate.id]]);
  const isolated = { id: id(38), from: 120, before: c(50, 0) };
  const received = (witness: Row, extra: Row[]) => prepareUsage([timed([witness, ...extra]), timed([point, right, tail])])
    .measure({ start: 105, end: 178 })[1].originIds;
  for (const from of [119, 120, 121]) assert.deepEqual(received(point, [{ ...isolated, from }]), [right.id, tail.id]);
  assert.deepEqual(received(point, [isolated, { ...isolated, id: id(39), before: c(60, 0) }]), [right.id, tail.id]);
  assert.deepEqual(received(point, [interval(40, 110, 130, 50, 60)]), [tail.id]);
  assert.deepEqual(received({ ...point, before: c(50, 0) }, []), [tail.id]);
});

test('each approved source accepts both modes and a repeated complete observation exactly once', () => {
  for (const source of ['codex-counter', 'codex-turn', 'approved-record'] as const) {
    const counts = c(100, 20, 80, 5);
    const delta = { ...interval(1, 0, 100, 0, 100), after: counts };
    for (const [mode, observation] of [['events', { id: id(1), at: 10, counts }], ['cumulative', delta]] as const) {
      const report = (copies: Row[]) => prepareUsage([run(copies, { source, mode })]).measureWithEvidence(null);
      const once = report([observation]);
      assert.deepEqual(report([observation, { ...observation }]), once);
      assert.deepEqual(once.rows[0].total, { ...counts, total: 120 });
      assert.deepEqual(once.rows[0].originIds, [observation.id]);
      assert.deepEqual(once.positiveRunIndices, new Set([0]));
    }
  }
});
