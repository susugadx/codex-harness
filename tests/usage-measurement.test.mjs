import test from 'node:test';
import assert from 'node:assert/strict';
import { measureUsage, prepareUsage } from '../scripts/lib/usage-measurement.mjs';

const id = n => n.toString(16).padStart(64, '0');
const c = (input, output, cachedInput = 0, reasoning = 0) => ({ input, cachedInput, output, reasoning });
const event = (n, at, input, output) => ({ id: id(n), at, counts: c(input, output) });
const interval = (n, from, to, before, after, sameGeneration = true) => ({ id: id(n), from, to, before: c(before, 0), after: c(after, 0), sameGeneration });
const run = (rows, options = {}) => ({ started: 0, ended: 100, usage: { source: 'codex-turn', scope: 'exclusive', complete: true, mode: 'events', rows, ...options } });

test('same origin reimport counts once, failed separate run remains additive', () => {
  const e = event(1, 20, 100, 20);
  const [a, b] = measureUsage([run([e, { ...e, id: e.id.toUpperCase() }]), run([event(2, 30, 20, 10)])], null);
  assert.equal(a.total.total, 120); assert.equal(a.events, 1);
  assert.equal(b.total.total, 30); assert.equal(a.total.total + b.total.total, 150);
});

test('compatible event copies complete optional subcounts once for their unique owner', () => {
  const original = event(1, 20, 100, 20);
  const withCounts = counts => ({ ...original, counts: { input: 100, output: 20, ...counts } });
  const expected = { ...c(100, 20, 15, 3), total: 120 };
  const parent = rows => run(rows, { scope: 'inclusive' });
  const view = (records, childIndex) => {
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
  const parent = (rows, options) => run(rows, { scope: 'inclusive', ...options });
  const check = records => {
    const child = measureUsage(records, null)[0];
    assert.deepEqual(child.originIds, [independent.id]);
    assert.equal(child.observed.total, 6);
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
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 136 });
  const child = (...rows) => timed([...rows, tail], 'exclusive');
  const parent = (...rows) => timed(rows, 'inclusive');
  const expected = { input: 26, output: 10, cachedInput: 6, reasoning: 3, total: 36 };
  const report = records => {
    const prepared = prepareUsage(records), daily = prepared.measure({ start: 110, end: 136 });
    assert.deepEqual(prepared.measure(null, records.map(() => 136)), daily);
    return daily.find((_, i) => records[i].usage.scope === 'exclusive');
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
  assert.equal(unrelated.observed.total, 36);
  assert.equal(unrelated.observed.cachedInput, null);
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

test('nonexclusive, incomplete, missing counts and open lifetime cannot be confirmed', () => {
  const missing = event(2, 10, 2, 3); missing.counts.output = null; missing.counts.cachedInput = null;
  const results = measureUsage([run([event(1, 10, 1, 1)], { scope: 'inclusive' }), run([missing]), run([], { complete: false }), { ...run([]), ended: null }], null);
  assert.equal(results[0].observed, null); assert.ok(results[0].reasons.includes('non_exclusive'));
  assert.equal(results[1].observed, null); assert.equal(results[1].total, null); assert.ok(results[1].reasons.includes('missing_counts'));
  assert.ok(results[2].reasons.includes('incomplete')); assert.ok(results[3].reasons.includes('open_run'));
});

test('positive run evidence uses the same eligible observations and reporting boundaries as allocation', () => {
  const inspect = (records, period, cutoffs, expected) => {
    const prepared = prepareUsage(records);
    const { rows, positiveRunIndices } = prepared.measureWithEvidence(period, cutoffs);
    assert.deepEqual(positiveRunIndices, new Set(expected));
    assert.deepEqual(prepared.measure(period, cutoffs), rows);
    assert.deepEqual(measureUsage(records, period, cutoffs), rows);
    positiveRunIndices.clear();
    assert.deepEqual(prepared.measureWithEvidence(period, cutoffs).positiveRunIndices, new Set(expected));
    return rows;
  };
  for (const counts of [c(5, null), c(null, 3), c(null, null, 7, null), c(null, null, null, 7)]) {
    const partial = { ...event(1, 20, 0, 0), counts };
    const records = [run([partial]), run([event(2, 20, 0, 0)]), run([event(3, 20, 4, 2)])];
    const rows = inspect(records, { start: 20, end: 30 }, undefined, [0, 2]);
    assert.equal(rows[0].observed, null);
    assert.equal(rows[0].total, null);
    assert.ok(rows[0].reasons.includes('missing_counts'));
    assert.deepEqual(rows[0].originIds, []);
    inspect(records, { start: 10, end: 20 }, undefined, []);
    inspect(records, null, [20, 100, 21], [2]);
    inspect([run([partial]), run([partial])], null, undefined, []);
    inspect([run([partial]), run([partial], { scope: 'inclusive' })], null, undefined, [0]);
    inspect([run([partial], { completeThrough: 20 }), run([partial], { source: 'invalid' })], null, undefined, []);
    inspect([run([partial, { ...partial, counts: c(7, 4) }])], null, undefined, []);
  }
  inspect([run([event(4, 20, null, 0)])], null, undefined, []);
  const partial = { ...interval(1, 10, 20, 5, 12), before: c(5, null) };
  const scoped = rows => run(rows, { mode: 'cumulative' });
  const window = { start: 10, end: 20 };
  const [row] = inspect([scoped([partial])], window, undefined, [0]);
  assert.equal(row.observed, null);
  assert.ok(row.reasons.includes('missing_counts'));
  inspect([scoped([partial])], null, [19], []);
  inspect([scoped([partial])], null, [20], [0]);
  inspect([scoped([partial])], { start: 15, end: 25 }, undefined, []);
  inspect([scoped([partial, interval(2, 14, 18, 6, 8)])], window, undefined, []);
  inspect([scoped([partial, interval(2, null, null, 6, 8)])], window, undefined, []);
  inspect([scoped([{ ...partial, sameGeneration: false }])], window, undefined, []);
  inspect([scoped([{ ...partial, counterGeneration: 'invalid' }])], window, undefined, []);
  inspect([run([event(4, 20, Number.MAX_SAFE_INTEGER, 1)])], null, undefined, []);
  const largest = event(4, 20, Number.MAX_SAFE_INTEGER, 0), plusOne = event(5, 21, 0, 1);
  const singleOverflow = event(6, 19, Number.MAX_SAFE_INTEGER, 1);
  for (const extra of [[], [event(7, 18, 7, null)], [singleOverflow]]) {
    for (const rows of [[...extra, largest, plusOne], [plusOne, largest, ...extra]]) {
      const [overflow] = inspect([run(rows)], { start: 10, end: 30 }, [30], [0]);
      assert.ok(overflow.reasons.includes('overflow'));
      assert.equal(overflow.observed, null);
      assert.equal(overflow.total, null);
      assert.deepEqual(overflow.originIds, []);
    }
  }
  inspect([run([singleOverflow, event(2, 20, 0, 0)])], null, undefined, []);
  inspect([run([singleOverflow, event(2, 20, null, 7)])], null, undefined, [0]);
  const largeInterval = { ...interval(8, 10, 15, 0, Number.MAX_SAFE_INTEGER), counterGeneration: id(901) };
  const smallInterval = { ...interval(9, 15, 20, 0, 1), counterGeneration: id(902) };
  for (const order of [[largeInterval, smallInterval], [smallInterval, largeInterval]]) {
    const [overflow] = inspect([scoped(order)], window, [20], [0]);
    assert.ok(overflow.reasons.includes('overflow'));
    assert.equal(overflow.observed, null);
    assert.deepEqual(overflow.originIds, []);
  }
  const nonzeroOutput = { ...partial, before: c(null, 3), after: c(null, 6) };
  inspect([scoped([nonzeroOutput])], window, undefined, [0]);
  inspect([scoped([{ ...nonzeroOutput, after: c(null, 3) }])], window, undefined, []);
  for (const [cached, reasoning, expected] of [[3, null, [0]], [null, 3, [0]], [0, 0, []],
    [Number.MAX_SAFE_INTEGER, 0, [0]], [Number.MAX_SAFE_INTEGER, 1, []]]) {
    const counts = c(null, null, cached, reasoning);
    const entry = { ...event(1, 15, 0, 0), counts };
    const delta = { ...interval(1, 10, 20, 0, 0), before: c(null, null, 0, 0), after: counts };
    for (const record of [run([entry]), scoped([delta])]) {
      const [result] = inspect([record], window, [20], expected);
      assert.equal(result.observed, null);
      assert.equal(result.total, null);
      assert.deepEqual(result.originIds, []);
      assert.ok(result.reasons.includes('missing_counts'));
    }
    inspect([scoped([{ ...delta, sameGeneration: false }])], window, [20], []);
    inspect([scoped([delta])], window, [19], []);
  }
  const invalidInner = { ...partial, before: c(5, null, 0, null), after: c(6, null, 3, 7) };
  inspect([scoped([invalidInner])], window, [20], []);
  inspect([run([{ ...event(1, 15, 0, 0), counts: c(1, null, 3, 7) }])], window, [20], []);
  assert.throws(() => prepareUsage([]).measureWithEvidence({ start: 1, end: 1 }), /invalid_measurement_input/);
});

test('half-open period and cumulative coverage boundaries', () => {
  const [e, outside] = measureUsage([run([event(1, 10, 1, 1), event(2, 20, 2, 2)]), { ...run([]), started: 30, ended: 40 }], { start: 10, end: 20 });
  assert.equal(e.total.total, 2); assert.equal(e.events, 1); assert.deepEqual(outside.reasons, []); assert.equal(outside.total.total, 0);
  const [valid, boundary, gap, overlap] = [
    run([interval(3, 10, 15, 0, 2), interval(4, 15, 20, 2, 5)], { mode: 'cumulative' }),
    run([interval(5, 5, 20, 0, 5)], { mode: 'cumulative' }),
    run([interval(6, 10, 15, 0, 2)], { mode: 'cumulative' }),
    run([interval(7, 10, 17, 0, 2), interval(8, 16, 20, 2, 5)], { mode: 'cumulative' })
  ].map(record => measureUsage([record], { start: 10, end: 20 })[0]);
  assert.equal(valid.total.total, 5); assert.ok(boundary.reasons.includes('boundary')); assert.equal(boundary.observed, null);
  assert.ok(gap.reasons.includes('gap')); assert.ok(overlap.reasons.includes('overlap')); assert.equal(overlap.observed, null);
});

test('reset and overflow are never silently assigned', () => {
  const [reset, changedGeneration, overflow] = measureUsage([
    run([interval(1, 0, 100, 9, 2)], { mode: 'cumulative' }),
    run([interval(2, 0, 100, 0, 2, false)], { mode: 'cumulative' }),
    run([event(3, 1, Number.MAX_SAFE_INTEGER, 0), event(4, 2, 1, 0)])
  ], null);
  assert.ok(reset.reasons.includes('reset')); assert.equal(reset.observed, null);
  assert.ok(changedGeneration.reasons.includes('reset')); assert.equal(overflow.observed, null); assert.ok(overflow.reasons.includes('overflow'));
});

test('invalid origin, zero interval and out-of-run rows fail closed without echoing values', () => {
  const bad = event(1, 10, 1, 2); bad.id = 'private-value';
  const [a, b, d] = measureUsage([run([bad]), run([interval(2, 10, 10, 0, 1)], { mode: 'cumulative' }), run([event(3, 100, 1, 2)])], null);
  assert.ok(a.reasons.includes('invalid_row')); assert.ok(b.reasons.includes('invalid_row')); assert.ok(d.reasons.includes('outside_run'));
  assert.ok(!JSON.stringify(a).includes('private-value'));
});

test('adjacent cumulative snapshots must agree at the shared boundary', () => {
  const good = run([interval(1, 0, 50, 0, 20), interval(2, 50, 100, 20, 30)], { mode: 'cumulative' });
  const up = run([interval(3, 0, 50, 0, 20), interval(4, 50, 100, 25, 30)], { mode: 'cumulative' });
  const down = run([interval(5, 0, 50, 0, 20), interval(6, 50, 100, 10, 30)], { mode: 'cumulative' });
  const [a, b, d] = [good, up, down].map(record => measureUsage([record], null)[0]);
  assert.equal(a.total.total, 30);
  for (const r of [b, d]) { assert.equal(r.total, null); assert.equal(r.observed, null); assert.ok(r.reasons.includes('discontinuity')); }
  const [phase] = measureUsage([run([interval(7, 0, 20, 0, 3), interval(8, 20, 50, 3, 9), interval(9, 50, 100, 9, 12)], { mode: 'cumulative' })], { start: 20, end: 50 });
  assert.equal(phase.total.total, 6);
});

test('zero-duration trials require evidence at their instant', () => {
  const instant = (rows, options = {}) => ({ ...run(rows, options), started: 10, ended: 10 });
  const [observed, empty, unavailable, cumulative] = measureUsage([
    instant([event(1, 10, 10, 2)]), instant([]), { started: 10, ended: 10 }, instant([], { mode: 'cumulative' })
  ], { start: 10, end: 20 });
  assert.equal(observed.total.total, 12); assert.equal(observed.events, 1);
  assert.equal(empty.total.total, 0); assert.equal(unavailable.total, null); assert.ok(unavailable.reasons.includes('invalid_usage'));
  assert.equal(cumulative.total, null); assert.ok(cumulative.reasons.includes('zero_duration'));
  assert.equal(measureUsage([instant([event(2, 10, 2, 3)])], null)[0].total.total, 5);
  const [outside] = measureUsage([{ started: 10, ended: 10 }], { start: 0, end: 10 });
  assert.equal(outside.total.total, 0); assert.deepEqual(outside.reasons, []);
});

test('events outside the phase but inside the run do not affect the phase total', () => {
  const [r] = measureUsage([run([event(1, 5, 10, 1), event(2, 15, 20, 2), event(3, 25, 30, 3)])], { start: 10, end: 20 });
  assert.equal(r.total.total, 22); assert.equal(r.events, 1); assert.deepEqual(r.reasons, []);
});

test('a discontinuity at a phase boundary quarantines each adjacent phase', () => {
  const bad = { ...run([interval(1, 110, 140, 0, 10), interval(2, 140, 200, 0, 20)], { mode: 'cumulative' }), started: 110, ended: 200 };
  for (const period of [null, { start: 110, end: 140 }, { start: 140, end: 200 }]) {
    const [r] = measureUsage([bad], period);
    assert.equal(r.observed, null); assert.equal(r.total, null); assert.ok(r.reasons.includes('discontinuity'));
  }
  const good = { ...bad, usage: { ...bad.usage, rows: [interval(3, 110, 140, 0, 10), interval(4, 140, 200, 10, 30)] } };
  assert.equal(measureUsage([good], { start: 110, end: 140 })[0].total.total, 10);
  assert.equal(measureUsage([good], { start: 140, end: 200 })[0].total.total, 20);
});

test('open event periods require an exclusive completeThrough watermark', () => {
  const open = (rows, options = {}) => ({ ...run(rows, options), ended: null });
  const period = { start: 10, end: 20 };
  const [covered, missing, short, equal, after, invalid] = measureUsage([
    open([event(1, 15, 3, 2)], { completeThrough: 20 }),
    open([]), open([], { completeThrough: 19 }),
    open([event(2, 20, 1, 1)], { completeThrough: 20 }),
    open([event(3, 21, 1, 1)], { completeThrough: 20 }),
    open([], { completeThrough: -1 })
  ], period);
  assert.equal(covered.total.total, 5);
  for (const r of [missing, short]) { assert.equal(r.total, null); assert.equal(r.observed, null); }
  assert.ok(missing.reasons.includes('missing_coverage')); assert.ok(short.reasons.includes('incomplete_coverage'));
  for (const r of [equal, after]) { assert.equal(r.observed, null); assert.ok(r.reasons.includes('outside_coverage')); }
  assert.ok(invalid.reasons.includes('invalid_coverage'));
  assert.equal(measureUsage([open([], { completeThrough: 20 })], period)[0].total.total, 0);
  const cumulative = open([interval(4, 10, 20, 0, 4)], { mode: 'cumulative' });
  assert.equal(measureUsage([cumulative], period)[0].total.total, 4);
});

test('closed event runs respect a previously captured coverage watermark', () => {
  const snapshot = run([event(1, 130, 6, 2)], { completeThrough: 160 });
  const closed = { ...snapshot, started: 110, ended: 200 };
  const active = { ...closed, ended: null };
  for (const trial of [closed, active]) {
    for (const period of [null, { start: 110, end: 200 }, { start: 160, end: 200 }]) {
      const [r] = measureUsage([trial], period);
      assert.equal(r.total, null); assert.ok(r.reasons.includes('incomplete_coverage'));
      if (period?.start === 160) assert.equal(r.observed, null);
    }
    assert.equal(measureUsage([trial], { start: 110, end: 160 })[0].total.total, 8);
    const beyond = { ...trial, usage: { ...trial.usage, rows: [event(2, 160, 1, 0)] } };
    const [r] = measureUsage([beyond], { start: 110, end: 160 });
    assert.equal(r.observed, null); assert.ok(r.reasons.includes('outside_coverage'));
  }
  const updated = { ...closed, usage: { ...closed.usage, completeThrough: 200 } };
  assert.equal(measureUsage([updated], null)[0].total.total, 8);
  const closedComplete = { ...closed, usage: { ...closed.usage } };
  delete closedComplete.usage.completeThrough;
  assert.equal(measureUsage([closedComplete], null)[0].total.total, 8);
  const malformed = { ...closed, usage: { ...closed.usage, completeThrough: null } };
  assert.ok(measureUsage([malformed], null)[0].reasons.includes('invalid_coverage'));
  const instant = { ...run([], { completeThrough: 10 }), started: 10, ended: 10 };
  assert.ok(measureUsage([instant], null)[0].reasons.includes('incomplete_coverage'));
});

test('a sole exclusive owner survives identical inclusive parent records', () => {
  const e = event(1, 20, 100, 20);
  const child = run([e]);
  const parent = run([{ ...e }], { scope: 'inclusive', source: 'approved-record' });
  const [a, b] = measureUsage([child, parent], null);
  assert.equal(a.total.total, 120); assert.equal(a.observed.total, 120);
  assert.equal(b.total, null); assert.equal(b.observed, null);
  assert.ok(b.reasons.includes('non_exclusive')); assert.ok(!b.reasons.includes('conflicting_id'));
  // Ownership must also be compared when one execution is outside the period.
  const outside = { ...parent, started: 15, ended: 30 };
  const [current] = measureUsage([child, outside], { start: 0, end: 10 });
  assert.equal(current.total.total, 0);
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
  assert.equal(measureUsage([baseline, run([unrelated])], null)[0].total.total, 8);
  const [inclusiveChild, inclusiveParent] = measureUsage([baseline, run([e], { scope: 'inclusive' })], null);
  assert.equal(inclusiveChild.total.total, 8); assert.ok(inclusiveParent.reasons.includes('non_exclusive'));
});

test('inclusive duplicate cannot validate an impossible cumulative subcount delta', () => {
  const row = { id: id(1), from: 0, to: 100, before: c(10, 0, 0), after: c(11, 0, 2), sameGeneration: true };
  const [a, b] = measureUsage([run([row], { mode: 'cumulative' }), run([row], { mode: 'cumulative', scope: 'inclusive' })], null);
  for (const r of [a, b]) { assert.equal(r.observed, null); assert.ok(r.reasons.includes('conflicting_id')); }
});

test('acceptance cutoffs constrain events in lifetime and phase without losing known earlier work', () => {
  const trial = { ...run([event(1, 142, 6, 2), event(2, 145, 8, 2), event(3, 150, 10, 0)]), started: 140, ended: 160 };
  const [lifetime] = measureUsage([trial], null, [145]);
  assert.equal(lifetime.total.total, 8); assert.equal(lifetime.events, 1);
  assert.equal(measureUsage([trial], { start: 140, end: 160 }, [145])[0].total.total, 8);
  assert.equal(measureUsage([trial], { start: 145, end: 160 }, [145])[0].total.total, 0);
  assert.equal(measureUsage([trial], null, [null])[0].total.total, 28);
  assert.equal(measureUsage([trial], null)[0].total.total, 28);
  const instant = { ...run([event(4, 145, 3, 1)]), started: 145, ended: 145 };
  assert.equal(measureUsage([instant], null, [145])[0].total.total, 0);
  assert.equal(measureUsage([instant], null, [146])[0].total.total, 4);
});

test('acceptance cutoff retains cumulative lower bound and watermark applies to effective end', () => {
  const cumulative = { ...run([interval(1, 140, 144, 0, 5), interval(2, 144, 150, 5, 10)], { mode: 'cumulative' }), started: 140, ended: 150 };
  const [r] = measureUsage([cumulative], null, [145]);
  assert.equal(r.observed.total, 5); assert.equal(r.total, null); assert.ok(r.reasons.includes('boundary'));
  assert.equal(measureUsage([cumulative], { start: 140, end: 144 }, [145])[0].total.total, 5);
  const closed = { ...run([event(3, 142, 6, 2)], { completeThrough: 145 }), started: 140, ended: 160 };
  const open = { ...closed, ended: null };
  for (const trial of [closed, open]) {
    assert.equal(measureUsage([trial], null, [145])[0].total.total, 8);
    assert.ok(measureUsage([trial], null, [146])[0].reasons.includes('incomplete_coverage'));
  }
});

test('cutoff does not hide conflicting origins and its shape is validated', () => {
  const e = event(1, 150, 6, 2);
  const a = { ...run([event(2, 142, 1, 1), e]), started: 140, ended: 160 };
  const b = { ...run([e]), started: 140, ended: 160 };
  assert.ok(measureUsage([a, b], null, [145, 145])[0].reasons.includes('conflicting_id'));
  for (const cutoffs of [null, [], [145, 146], [undefined], [NaN], [1.5], new Array(1)]) {
    assert.throws(() => measureUsage([a], null, cutoffs), { message: 'invalid_measurement_input' });
  }
});

test('inclusive cumulative endpoint inconsistency invalidates the shared row only', () => {
  const shared = interval(1, 10, 20, 0, 5);
  const parent = rows => ({ ...run(rows, { mode: 'cumulative', scope: 'inclusive' }), started: 10, ended: 30 });
  const child = { ...run([shared], { mode: 'cumulative' }), started: 10, ended: 20 };
  const good = parent([shared, interval(2, 20, 30, 5, 8)]);
  assert.equal(measureUsage([child, good], { start: 10, end: 20 }, [20, 20])[0].total.total, 5);
  const bad = parent([shared, interval(3, 20, 30, 0, 8)]);
  for (const period of [null, { start: 10, end: 20 }]) {
    const [result] = measureUsage([child, bad], period, [20, 20]);
    assert.equal(result.total, null); assert.equal(result.observed, null); assert.ok(result.reasons.includes('conflicting_id'));
  }
  // A mismatch at another endpoint does not implicate the shared row.
  const unrelated = parent([shared, interval(4, 22, 25, 0, 1), interval(5, 25, 30, 0, 1)]);
  assert.equal(measureUsage([child, unrelated], { start: 10, end: 20 }, [20, 20])[0].total.total, 5);
  const badBefore = parent([interval(6, 10, 15, 0, 3), interval(7, 15, 20, 0, 5)]);
  const sharedRight = { ...run([interval(7, 15, 20, 0, 5)], { mode: 'cumulative' }), started: 15, ended: 20 };
  assert.ok(measureUsage([sharedRight, badBefore], { start: 15, end: 20 })[0].reasons.includes('conflicting_id'));
});

test('same-start and same-end snapshot contradictions invalidate the shared owner', () => {
  const shared = interval(1, 120, 160, 0, 8);
  const child = { ...run([shared], { mode: 'cumulative' }), started: 120, ended: 160 };
  const parent = extra => ({ ...run([shared, extra], { mode: 'cumulative', scope: 'inclusive' }), started: 120, ended: 160 });
  const cases = [interval(2, 145, 160, 4, 19), interval(3, 120, 155, 4, 7)];
  for (const extra of cases) {
    for (const [period, cutoffs] of [[null, [null, null]], [{ start: 120, end: 140 }, [140, 140]], [{ start: 140, end: 160 }, [160, 160]]]) {
      const [r] = measureUsage([child, parent(extra)], period, cutoffs);
      assert.equal(r.observed, null); assert.equal(r.total, null); assert.ok(r.reasons.includes('conflicting_id'));
    }
  }
  // Matching endpoint values do not contradict the shared snapshot. Parent's
  // own overlapping intervals still prevent its result from being counted.
  for (const extra of [interval(4, 145, 160, 4, 8), interval(5, 120, 155, 0, 7)]) {
    const [r, inclusive] = measureUsage([child, parent(extra)], null);
    assert.equal(r.total.total, 8); assert.ok(inclusive.reasons.includes('overlap'));
  }
});

test('unrelated invalid and reset rows do not invalidate a valid shared origin', () => {
  const shared = interval(1, 120, 160, 0, 8);
  const bridge = interval(2, 160, 170, 8, 9);
  const reset = interval(3, 170, 190, 9, 1, false);
  const child = { ...run([shared], { mode: 'cumulative' }), started: 120, ended: 160 };
  const makeParent = rows => ({ ...run(rows, { mode: 'cumulative', scope: 'inclusive' }), started: 120, ended: 200 });
  for (const extra of [reset, { ...reset, id: id(4), before: null }, { ...reset, id: id(5), sameGeneration: true, before: c(null, 0) }]) {
    const parent = makeParent([shared, bridge, extra]);
    for (const period of [null, { start: 120, end: 160 }]) {
      const [a, b] = measureUsage([child, parent], period);
      assert.equal(a.total.total, 8); assert.equal(a.observed.total, 8);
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
  assert.equal(child.total.total, 8); assert.ok(parent.reasons.includes('invalid_row')); assert.equal(parent.total, null);
});

test('invalid opposite snapshot still exposes the known shared endpoint', () => {
  const shared = interval(1, 120, 160, 0, 8);
  const child = { ...run([shared], { mode: 'cumulative' }), started: 120, ended: 160 };
  const parent = extra => ({ ...run([shared, extra], { mode: 'cumulative', scope: 'inclusive' }), started: 120, ended: 190 });
  const invalid = (n, from, to, before, after) => ({ ...interval(n, from, to, before, after), after: c(after, 0, after + 1) });
  for (const extra of [invalid(2, 160, 190, 4, 12), invalid(3, 120, 190, 4, 12)]) {
    for (const period of [null, { start: 120, end: 160 }]) {
      const [r] = measureUsage([child, parent(extra)], period);
      assert.equal(r.total, null); assert.equal(r.observed, null); assert.ok(r.reasons.includes('conflicting_id'));
    }
  }
  // A valid shared endpoint still proves consistency when the opposite end is invalid.
  const goodShared = invalid(4, 160, 190, 8, 12);
  assert.equal(measureUsage([child, parent(goodShared)], null)[0].total.total, 8);
  const invalidShared = { ...interval(5, 160, 190, 8, 12), before: c(8, 0, 9) };
  assert.ok(measureUsage([child, parent(invalidShared)], null)[0].reasons.includes('conflicting_id'));
  const missingShared = { ...interval(6, 160, 190, 8, 12), before: c(null, 0) };
  assert.equal(measureUsage([child, parent(missingShared)], null)[0].total.total, 8);
  const other = invalid(7, 170, 190, 4, 12);
  assert.equal(measureUsage([child, parent(other)], null)[0].total.total, 8);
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
  assert.equal(same.observed.total, 8); assert.equal(same.events, 1); assert.equal(same.total, null); assert.ok(same.reasons.includes('conflicting_id'));
  const [first, retry] = measureUsage([run([good, duplicateA]), run([duplicateA, event(3, 30, 2, 1)])], null);
  assert.equal(first.observed.total, 8); assert.equal(retry.observed.total, 3);
  assert.equal(first.total, null); assert.equal(retry.total, null);
  const [outside] = measureUsage([run([good, duplicateA]), run([duplicateA])], { start: 0, end: 15 });
  assert.equal(outside.observed.total, 8); assert.equal(outside.total, null);
  const [only] = measureUsage([run([duplicateA]), run([duplicateA])], null);
  assert.equal(only.observed, null);
});

test('a complementary cumulative endpoint retains known usage and overlaps remain unassignable', () => {
  const rows = [interval(1, 0, 10, 0, 3), interval(2, 10, 20, 3, 7), interval(3, 20, 30, 7, 9)];
  rows[2].before = c(null, 0);
  const [r] = measureUsage([run(rows, { mode: 'cumulative' })], { start: 0, end: 30 });
  assert.equal(r.observed.total, 7);
  assert.equal(r.events, 2);
  assert.equal(r.total, null);
  assert.ok(r.reasons.includes('missing_counts'));
  const [onlyGood] = measureUsage([run(rows, { mode: 'cumulative' })], { start: 0, end: 10 });
  assert.equal(onlyGood.total.total, 3);
  const overlap = run([interval(4, 0, 10, 0, 3), interval(5, 10, 25, 3, 6), interval(6, 20, 30, 5, 7)], { mode: 'cumulative' });
  assert.equal(measureUsage([overlap], { start: 0, end: 30 })[0].observed.total, 3);
});

test('run and coverage violations reject only identifiable event rows', () => {
  const same = event(1, 150, 4, 1);
  const first = { ...run([event(2, 120, 4, 1), same], { completeThrough: 150 }), started: 100, ended: 160 };
  const second = { ...run([event(3, 120, 5, 2), same], { completeThrough: 140 }), started: 100, ended: 160 };
  const [a, b] = measureUsage([first, second], null);
  assert.equal(a.observed.total, 5); assert.equal(b.observed.total, 7);
  for (const r of [a, b]) { assert.equal(r.total, null); assert.ok(r.reasons.includes('outside_coverage')); assert.ok(r.reasons.includes('conflicting_id')); }
  for (const ended of [140, 150]) {
    const [r] = measureUsage([{ ...first, ended, usage: { ...first.usage, completeThrough: undefined } }], null);
    assert.equal(r.observed.total, 5); assert.equal(r.total, null); assert.ok(r.reasons.includes('outside_run'));
  }
  const beforeStart = { ...run([event(4, 90, 3, 1), event(5, 120, 5, 2)]), started: 100, ended: 160 };
  const [before] = measureUsage([beforeStart], null);
  assert.equal(before.observed.total, 7); assert.ok(before.reasons.includes('outside_run'));
  const [onlyBad] = measureUsage([{ ...run([same]), started: 100, ended: 150 }], null);
  assert.equal(onlyBad.observed, null);
});

test('row-local cumulative window violations retain independent measurements', () => {
  const trial = { ...run([interval(1, 100, 110, 0, 5), interval(2, 150, 170, 5, 10)], { mode: 'cumulative', complete: false }), started: 100, ended: 160 };
  const [r] = measureUsage([trial], null);
  assert.equal(r.observed.total, 5); assert.equal(r.total, null); assert.ok(r.reasons.includes('outside_run'));
  const malformed = { ...event(3, 125, 4, 1), counts: c(4, 1, 5) };
  const [raw] = measureUsage([run([event(4, 10, 6, 2), malformed])], null);
  assert.equal(raw.observed.total, 8); assert.ok(raw.reasons.includes('invalid_row')); assert.equal(raw.total, null);
  const [nonexclusive] = measureUsage([run([event(5, 10, 6, 2), malformed], { scope: 'inclusive' })], null);
  assert.equal(nonexclusive.observed, null);
  const [overflow] = measureUsage([run([event(6, 10, Number.MAX_SAFE_INTEGER, 0), event(7, 11, 1, 0)])], null);
  assert.equal(overflow.observed, null); assert.ok(overflow.reasons.includes('overflow'));
});

test('missing required counters do not erase independently observed rows', () => {
  const missing = event(1, 20, 4, 2); missing.counts.output = null;
  const [eventResult] = measureUsage([run([event(2, 10, 6, 2), missing])], null);
  assert.equal(eventResult.observed.total, 8); assert.equal(eventResult.total, null); assert.ok(eventResult.reasons.includes('missing_counts'));
  const partial = interval(3, 10, 20, 3, 7); partial.after.output = null;
  const [cumulative] = measureUsage([run([interval(4, 0, 10, 0, 3), partial], { mode: 'cumulative' })], { start: 0, end: 20 });
  assert.equal(cumulative.observed.total, 3); assert.equal(cumulative.total, null); assert.ok(cumulative.reasons.includes('missing_counts'));
});

test('overlapping cumulative components are isolated while independent intervals survive', () => {
  const first = interval(1, 0, 10, 0, 5);
  const conflict = interval(2, 20, 40, 5, 9);
  const overlap = interval(3, 30, 50, 7, 10);
  const unrelated = interval(4, 60, 70, 10, 13);
  const main = run([first, conflict, overlap, unrelated], { mode: 'cumulative', complete: false });
  const retry = run([conflict], { mode: 'cumulative', complete: false });
  const [r] = measureUsage([main, retry], { start: 0, end: 80 });
  assert.equal(r.observed.total, 8); assert.equal(r.events, 2); assert.equal(r.total, null);
  assert.ok(r.reasons.includes('overlap')); assert.ok(r.reasons.includes('conflicting_id'));
  const [partial] = measureUsage([main, retry], { start: 0, end: 30 });
  assert.equal(partial.observed.total, 5); assert.ok(!partial.reasons.includes('overlap'));
  const [cut] = measureUsage([main, retry], null, [30, 30]);
  assert.equal(cut.observed.total, 5); assert.ok(!cut.reasons.includes('overlap'));
  const [adjacent] = measureUsage([run([interval(5, 0, 10, 0, 3), interval(6, 10, 20, 3, 8)], { mode: 'cumulative' })], { start: 0, end: 20 });
  assert.equal(adjacent.total.total, 8);
  const same = interval(7, 0, 10, 0, 3);
  assert.equal(measureUsage([run([same, { ...same }], { mode: 'cumulative' })], { start: 0, end: 10 })[0].total.total, 3);
});

test('connected overlap groups isolate every member even when one member is otherwise skipped', () => {
  const rows = [interval(1, 0, 10, 0, 2), interval(2, 20, 30, 0, 1, false), interval(3, 25, 35, 1, 2), interval(4, 34, 40, 2, 3), interval(5, 50, 60, 3, 7)];
  const [r] = measureUsage([run(rows, { mode: 'cumulative', complete: false })], { start: 0, end: 60 });
  assert.equal(r.observed.total, 6); assert.equal(r.events, 2); assert.ok(r.reasons.includes('overlap'));
});

test('unnormalizable overlapping intervals still isolate their valid neighbors', () => {
  const independent = interval(1, 0, 10, 0, 3);
  const good = interval(2, 20, 40, 3, 8);
  const invalid = { ...interval(3, 30, 50, 4, 9), after: c(9, 0, 10) };
  const [r] = measureUsage([run([independent, good, invalid], { mode: 'cumulative', complete: false })], { start: 0, end: 50 });
  assert.equal(r.observed.total, 3); assert.equal(r.events, 1); assert.ok(r.reasons.includes('overlap'));
  assert.ok(r.reasons.includes('invalid_row'));
});

test('a malformed point cannot reserve interval coverage or supply a counter reading', () => {
  const key = id(901);
  const whole = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  for (const [at, value, otherAt, otherValue] of [
    ['from', 'before', 'to', 'after'], ['to', 'after', 'from', 'before'],
  ]) {
    const start = at === 'from' ? 100 : 144;
    const separate = { ...interval(3, start, start + 6, 0, 6), counterGeneration: id(902) };
    const timed = (rows, source = 'codex-counter') => ({ ...run(rows, { mode: 'cumulative', source }), started: 100, ended: 150 });
    const view = (row, others = []) => {
      const prepared = prepareUsage([timed([whole, row, separate]), ...others]);
      const daily = prepared.measure({ start: 100, end: 150 })[0];
      assert.deepEqual(prepared.measure(null, [150, ...others.map(() => 150)])[0], daily);
      return daily;
    };
    const point = { id: id(2), [at]: 125, [value]: c(25, 0), counterGeneration: key };
    for (const malformed of [
      { ...point, counterGeneration: 'malformed' },
      { ...point, [at]: '125' }, { ...point, [at]: 125.5 },
      { ...point, id: 'malformed' },
      { ...point, [value]: c(25, 'malformed') },
      { ...point, sameGeneration: 'malformed', [otherAt]: null, [otherValue]: { input: null } },
    ]) {
      const row = view(malformed);
      assert.equal(row.total, null);
      assert.equal(row.observed.total, 26);
      assert.deepEqual(row.originIds, [whole.id, separate.id]);
      assert.ok(row.reasons.includes('invalid_row'));
      assert.ok(!row.reasons.includes('overlap'));
      assert.ok(!row.reasons.includes('discontinuity'));
    }
    for (const partial of [
      { ...point, [otherAt]: 'malformed' }, { ...point, [otherValue]: { input: 0 } },
      { ...point, [otherValue]: { input: 'malformed' } }, { ...point, sameGeneration: true },
    ]) {
      const row = view(partial);
      assert.deepEqual(row.originIds, [separate.id]);
      assert.equal(row.observed.total, 6);
      assert.ok(row.reasons.includes('overlap'));
      assert.ok(row.reasons.includes('invalid_row'));
    }
    for (const unknown of [{ ...point, [at]: null }, { ...point, [at]: 'bad', [otherAt]: 'bad' },
      { ...point, [at]: 'bad', [otherValue]: { input: 0 } }, { ...point, [at]: 'bad', sameGeneration: true }]) {
      const row = view(unknown);
      assert.equal(row.observed, null);
      assert.ok(row.reasons.includes('invalid_row'));
    }
    const impossible = { ...point, [value]: c(25, 0, 26) };
    const local = view(impossible);
    assert.deepEqual(local.originIds, [separate.id]);
    assert.ok(local.reasons.includes('discontinuity'));
    assert.ok(!local.reasons.includes('overlap'));
    assert.equal(view({ ...impossible, counterGeneration: id(903) }).observed.total, 26);
    assert.equal(view({ ...impossible, counterGeneration: 'malformed' }).observed.total, 26);
    const consistent = { ...point, [value]: c(10, 0) };
    assert.equal(view(consistent, [timed([{ ...point, id: id(4) }], 'untrusted')]).observed.total, 26);
    assert.equal(view({ ...impossible, [at]: 145 }).observed.total, 26);
    assert.equal(view(consistent, [timed([{ ...impossible, id: id(4) }])]).observed.total, 26);
    for (const witness of [impossible, consistent, { ...impossible, id: id(4) }]) {
      for (const witnessStart of [100, 135]) {
        const other = { ...timed([witness]), started: witnessStart };
        const owner = timed([whole, impossible, separate]);
        for (const records of [[owner, other], [other, owner]]) {
          const measured = measureUsage(records, null)[records.indexOf(owner)];
          assert.deepEqual(measured.originIds, [separate.id]);
          assert.ok(measured.reasons.includes('discontinuity'));
        }
      }
    }
    const contradiction = view(point);
    assert.deepEqual(contradiction.originIds, [separate.id]);
    assert.ok(contradiction.reasons.includes('discontinuity'));
    assert.ok(!contradiction.reasons.includes('overlap'));
    const sameOrigin = view({ ...point, id: whole.id, counterGeneration: 'malformed' });
    assert.deepEqual(sameOrigin.originIds, [separate.id]);
    assert.ok(sameOrigin.reasons.includes('conflicting_id'));
    assert.ok(!sameOrigin.reasons.includes('overlap'));
  }
});

test('a malformed generation cannot claim coverage of an independent interval', () => {
  const good = { ...interval(1, 110, 140, 0, 20), counterGeneration: id(901) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 140 });
  const evaluate = rows => measureUsage([timed(rows)], null)[0];
  for (const partial of [interval(2, 115, 135, 1, 7), interval(2, 115, null, 1, 7),
    interval(2, null, 135, 1, 7), interval(2, null, null, 1, 7)]) {
    const malformed = { ...partial, counterGeneration: 'invalid' };
    const measured = evaluate([good, malformed]);
    assert.deepEqual(measured.originIds, [good.id]);
    assert.equal(measured.observed.total, 20);
    assert.ok(measured.reasons.includes('invalid_row'));
    assert.ok(!measured.reasons.includes('overlap'));
    const original = evaluate([good, { ...malformed, id: good.id }]);
    assert.equal(original.observed, null);
    assert.ok(original.reasons.includes('conflicting_id'));
    assert.equal(evaluate([good, { ...partial, counterGeneration: id(901) }]).observed, null);
    assert.equal(evaluate([good, partial]).observed, null);
  }
});

test('an interval with unknown placement cannot prove other intervals independent', () => {
  const unplaced = { ...interval(2, 20, 30, 3, 5), from: null };
  const [r] = measureUsage([run([interval(1, 0, 10, 0, 3), unplaced], { mode: 'cumulative' })], { start: 0, end: 30 });
  assert.equal(r.observed, null); assert.ok(r.reasons.includes('invalid_row'));
});

test('cumulative rows without an observation report an error without claiming coverage', () => {
  const known = interval(1, 10, 20, 0, 6);
  const timed = rows => run(rows, { mode: 'cumulative' });
  const view = rows => prepareUsage([timed(rows)]).measureWithEvidence({ start: 10, end: 20 });
  for (const empty of [null, false, 0, '', {}, [], { id: id(2) },
    { id: id(2), from: null, to: null, before: { input: null }, after: {}, counterGeneration: id(901) }]) {
    for (const records of [[empty, known], [known, empty]]) {
      const { rows: [r], positiveRunIndices } = view(records);
      assert.equal(r.observed.total, 6);
      assert.deepEqual(r.originIds, [known.id]);
      assert.equal(r.total, null);
      assert.ok(r.reasons.includes('invalid_row'));
      assert.deepEqual(positiveRunIndices, new Set([0]));
    }
  }
  for (const claim of [{ id: id(2), before: { input: 0 } }, { id: id(2), sameGeneration: true },
    { id: id(2), to: 15, before: c(3, 0) }]) {
    const { rows: [r], positiveRunIndices } = view([claim, known]);
    assert.equal(r.observed, null);
    assert.deepEqual(r.originIds, []);
    assert.deepEqual(positiveRunIndices, new Set());
  }
  assert.ok(view([{ id: known.id }, known]).rows[0].reasons.includes('conflicting_id'));
});

test('overlap and conflicting IDs cannot hide row diagnostics', () => {
  const normal = interval(1, 0, 10, 0, 3);
  const reset = interval(2, 20, 40, 9, 2, false);
  const mismatch = interval(3, 20, 35, 1, 4);
  const [r] = measureUsage([run([normal, reset, mismatch], { mode: 'cumulative', complete: false })], { start: 0, end: 30 });
  assert.equal(r.observed.total, 3); assert.equal(r.total, null);
  for (const code of ['overlap', 'reset', 'boundary']) assert.ok(r.reasons.includes(code), code);
  assert.ok(r.reasons.includes('discontinuity'));
  const preceding = interval(8, 12, 20, 0, 1);
  const [contradiction] = measureUsage([run([normal, reset, mismatch, preceding],
    { mode: 'cumulative', complete: false })], { start: 0, end: 30 });
  assert.equal(contradiction.observed.total, 3);
  for (const code of ['overlap', 'discontinuity', 'reset', 'boundary']) assert.ok(contradiction.reasons.includes(code), code);
  const missing = interval(4, 20, 40, 1, 3); missing.after.output = null;
  const [m] = measureUsage([run([normal, missing, interval(5, 25, 35, 1, 2)], { mode: 'cumulative', complete: false })], { start: 0, end: 30 });
  for (const code of ['overlap', 'boundary', 'missing_counts']) assert.ok(m.reasons.includes(code), code);
  const sameIdA = interval(6, 20, 40, 0, 4);
  const sameIdB = interval(6, 20, 40, 4, 0, false);
  const [conflict] = measureUsage([run([normal, sameIdA, sameIdB], { mode: 'cumulative', complete: false })], { start: 0, end: 50 });
  assert.equal(conflict.observed.total, 3);
  for (const code of ['overlap', 'conflicting_id', 'reset']) assert.ok(conflict.reasons.includes(code), code);
  const e = event(7, 20, 1, 1), em = { ...e, counts: c(1, null) };
  const [v] = measureUsage([run([event(8, 10, 3, 1), e, em])], null);
  assert.equal(v.observed.total, 4); assert.ok(v.reasons.includes('conflicting_id')); assert.ok(v.reasons.includes('missing_counts'));
});


test('only an unplaceable cumulative interval that could overlap erases a subtotal', () => {
  const complete = interval(1, 30, 70, 0, 12);
  const options = { mode: 'cumulative' };
  const period = { start: 30, end: 70 };
  const [bounded] = measureUsage([run([
    interval(2, null, 20, 0, 3), complete, interval(3, 80, null, 12, 14),
    interval(4, 80, 80, 14, 14), interval(5, 25, 22, 1, 2), interval(6, 90, 80, 14, 16),
  ], options)], period);
  assert.equal(bounded.observed.total, 12);
  assert.deepEqual(bounded.originIds, [complete.id]);
  assert.ok(bounded.reasons.includes('invalid_row'));
  for (const unclear of [interval(2, null, 40, 0, 3), interval(3, 55, null, 12, 14), interval(4, 40, 40, 3, 4), interval(5, 80, 20, 3, 4)]) {
    const [uncertain] = measureUsage([run([complete, unclear], options)], period);
    assert.equal(uncertain.observed, null);
    assert.deepEqual(uncertain.originIds, []);
  }
});


test('an inconsistent overlapping snapshot invalidates a parent-child shared cumulative origin', () => {
  const shared = interval(1, 20, 70, 0, 8);
  const later = interval(3, 80, 100, 8, 11);
  const child = run([shared, later], { mode: 'cumulative' });
  const evaluate = (inner, period) => measureUsage([
    run([shared, inner], { mode: 'cumulative', scope: 'inclusive' }), child,
  ], period)[1];
  const aligned = evaluate(interval(2, 30, 50, 2, 7), { start: 20, end: 70 });
  assert.equal(aligned.total.total, 8);
  assert.deepEqual(aligned.originIds, [shared.id]);
  for (const contradictory of [
    interval(2, 30, 50, 2, 12),
    interval(2, 30, 50, 6, 1, false),
    { ...interval(2, 30, 50, 12, 14), to: null, after: null },
  ]) {
    const conflict = evaluate(contradictory, { start: 20, end: 70 });
    assert.equal(conflict.total, null);
    assert.equal(conflict.observed, null);
    assert.ok(conflict.reasons.includes('conflicting_id'));
    const disjoint = evaluate(contradictory, { start: 20, end: 100 });
    assert.equal(disjoint.observed.total, 3);
    assert.deepEqual(disjoint.originIds, [later.id]);
  }
  const separateGeneration = evaluate(interval(2, 75, 79, 8, 1, false), { start: 20, end: 100 });
  assert.equal(separateGeneration.observed.total, 11);
  assert.deepEqual(separateGeneration.originIds, [shared.id, later.id]);
});


test('known overlapping snapshots cannot increase cache or reasoning more than their totals', () => {
  const shared = { ...interval(1, 20, 70, 0, 8), after: c(8, 8, 4, 4) };
  const inner = { ...interval(2, 30, 50, 3, 4), before: c(3, 3), after: c(4, 4) };
  const evaluate = other => measureUsage([
    run([shared, other], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared], { mode: 'cumulative' }),
  ], { start: 20, end: 70 })[1];
  assert.equal(evaluate(inner).total.total, 16);
  for (const after of [c(5, 4), c(4, 5)]) {
    const conflict = evaluate({ ...inner, after });
    assert.equal(conflict.observed, null);
    assert.equal(conflict.total, null);
    assert.ok(conflict.reasons.includes('conflicting_id'));
  }
});


test('a later counter contradiction does not invalidate a preceding shared interval', () => {
  const shared = interval(1, 20, 50, 0, 8);
  const touching = interval(2, 40, 80, 7, 12);
  const reset = interval(3, 60, 70, 12, 9, false);
  const [parent, child] = measureUsage([
    run([shared, touching, reset], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared], { mode: 'cumulative' }),
  ], { start: 20, end: 50 });
  assert.ok(parent.reasons.includes('overlap'));
  assert.equal(child.total.total, 8);
  assert.deepEqual(child.originIds, [shared.id]);
});

test('rows with invalid or nonexclusive usage metadata never count as observations', () => {
  const exclusive = run([event(2, 20, 3, 2)]);
  for (const options of [{ scope: undefined }, { scope: 'typo' }, { scope: 'inclusive' }, { source: 'typo' }]) {
    const [unqualified, qualified] = measureUsage([run([event(1, 20, 5, 4)], options), exclusive], null);
    assert.equal(unqualified.observed, null);
    assert.equal(unqualified.total, null);
    assert.equal(unqualified.events, 0);
    assert.deepEqual(unqualified.originIds, []);
    assert.ok(unqualified.reasons.includes(options.scope === 'inclusive' ? 'non_exclusive' : 'invalid_usage'));
    assert.equal(qualified.total.total, 5);
    assert.deepEqual(qualified.originIds, [id(2)]);
  }
});


test('conflicting snapshots at an internal timestamp invalidate only intervals containing that timestamp', () => {
  const shared = interval(1, 20, 70, 0, 8);
  const other = interval(4, 80, 100, 8, 11);
  const evaluate = (points, period) => measureUsage([
    run([shared, ...points], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared, other], { mode: 'cumulative' }),
  ], period)[1];
  const normal = [interval(2, 30, 45, 2, 5), interval(3, 30, 55, 2, 6)];
  assert.equal(evaluate(normal, { start: 20, end: 70 }).total.total, 8);
  const conflict = [normal[0], interval(3, 30, 55, 4, 6)];
  const measured = evaluate(conflict, { start: 20, end: 100 });
  assert.equal(measured.total, null);
  assert.equal(measured.observed.total, 3);
  assert.deepEqual(measured.originIds, [other.id]);
  const separate = [interval(2, 72, 76, 9, 10), interval(3, 72, 78, 10, 11)];
  assert.equal(evaluate(separate, { start: 20, end: 70 }).total.total, 8);
});

test('complementary observations at one timestamp constrain the inner counters', () => {
  const shared = { ...interval(1, 20, 70, 0, 20), after: c(20, 0, 10) };
  const point = (n, from, before) => ({ id: id(n), from, before, to: null, after: null, sameGeneration: false });
  const parentPoints = [point(2, 30, { input: 10, output: 0 }), point(3, 30, { cachedInput: 7 })];
  const evaluate = (last, points = parentPoints) => measureUsage([
    run([shared, ...points, point(4, 45, last)], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared], { mode: 'cumulative' }),
  ], { start: 20, end: 70 })[1];
  assert.equal(evaluate(c(12, 0, 9)).total.total, 20);
  const conflict = evaluate(c(12, 0, 10));
  assert.equal(conflict.total, null);
  assert.deepEqual(conflict.originIds, []);
  assert.ok(conflict.reasons.includes('conflicting_id'));
  const impossible = [parentPoints[0], point(3, 30, { cachedInput: 11 })];
  assert.equal(evaluate(c(12, 0, 9), impossible).total, null);
});


test('partial cumulative observations constrain subcounter growth across timestamps', () => {
  const shared = { ...interval(1, 20, 70, 10, 20), before: c(10, 10), after: c(20, 20, 10, 10) };
  const point = (n, from, before) => ({ id: id(n), from, before, to: null, after: null, sameGeneration: false });
  const evaluate = (prior, later) => measureUsage([
    run([shared, point(2, 30, prior), point(3, 50, later)], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared], { mode: 'cumulative' }),
  ], { start: 20, end: 70 })[1];
  for (const [inner, whole] of [['cachedInput', 'input'], ['reasoning', 'output']]) {
    const consistent = evaluate({ [inner]: 7 }, { [whole]: 17 });
    assert.equal(consistent.total.total, 20);
    assert.equal(evaluate({ [inner]: 7, [whole]: 6 }, { [whole]: 17 }).total, null);
    for (const later of [6, 11, 16]) {
      const inconsistent = evaluate({ [inner]: 7 }, { [whole]: later });
      assert.equal(inconsistent.total, null);
      assert.equal(inconsistent.observed, null);
      assert.ok(inconsistent.reasons.includes('conflicting_id'));
    }
  }
});


test('shared endpoint consensus accepts complementary observations and rejects inconsistent values', () => {
  const shared = { ...interval(1, 20, 70, 0, 8), after: c(8, 5) };
  const whole = { id: id(2), from: 70, before: { input: 8 }, to: null, after: null, sameGeneration: false };
  const output = { id: id(3), from: 70, before: { output: 5 }, to: null, after: null, sameGeneration: false };
  const evaluate = supplementary => measureUsage([
    run([shared, whole, supplementary], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared], { mode: 'cumulative' }),
  ], { start: 20, end: 70 })[1];
  const resolved = evaluate(output);
  assert.equal(resolved.total.total, 13);
  assert.deepEqual(resolved.originIds, [shared.id]);
  const invalid = evaluate({ ...output, before: { output: 6 } });
  assert.equal(invalid.total, null);
  assert.deepEqual(invalid.originIds, []);
  assert.ok(invalid.reasons.includes('conflicting_id'));
});


test('event coverage datum cannot turn a cumulative interval into a confirmed zero', () => {
  const counter = interval(1, 10, 20, 0, 12);
  const period = { start: 10, end: 20 };
  const baseline = measureUsage([run([counter], { mode: 'cumulative' })], period)[0];
  const withEventCoverage = measureUsage([run([counter], { mode: 'cumulative', completeThrough: -1 })], period)[0];
  assert.equal(baseline.total.total, 12);
  assert.deepEqual(withEventCoverage, baseline);
  const badEventCoverage = measureUsage([run([event(2, 15, 7, 5)], { completeThrough: -1 })], period)[0];
  assert.equal(badEventCoverage.total, null);
  assert.equal(badEventCoverage.events, 0);
  assert.ok(badEventCoverage.reasons.includes('invalid_coverage'));
});


test('a shared counter does not count overlapping origins owned by different children', () => {
  const a = interval(1, 100, 120, 0, 20);
  const b = interval(2, 110, 130, 10, 30);
  const disjoint = interval(3, 135, 145, 30, 36);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 90, ended: 150 });
  const childA = timed([a], 'exclusive');
  const childB = timed([b, disjoint], 'exclusive');
  const period = { start: 100, end: 145 };
  const [, first, second] = measureUsage([timed([a, b, disjoint], 'inclusive'), childA, childB], period);
  assert.equal(first.observed, null);
  assert.ok(first.reasons.includes('overlap'));
  assert.equal(second.observed.total, 6);
  assert.deepEqual(second.originIds, [disjoint.id]);
  assert.ok(second.reasons.includes('overlap'));
  const missing = measureUsage([childA, childB], period);
  assert.ok(missing.every(r => r.reasons.includes('overlap')));
  assert.deepEqual(missing.map(r => r.originIds), [[], [disjoint.id]]);
});

test('shared cumulative owners compare internal points before accepting one exclusive origin', () => {
  const shared = interval(1, 100, 140, 0, 40);
  const point = (n, value) => ({ id: id(n), from: 110, to: null, before: c(value, 0), after: null, sameGeneration: false });
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 140 });
  const evaluate = value => measureUsage([
    timed([shared, point(2, 5)], 'inclusive'),
    timed([shared, point(3, value)], 'inclusive'),
    timed([shared], 'exclusive'),
  ], { start: 100, end: 140 })[2];
  const control = evaluate(5);
  assert.equal(control.total.total, 40);
  assert.deepEqual(control.originIds, [shared.id]);
  const conflict = evaluate(15);
  assert.equal(conflict.observed, null);
  assert.equal(conflict.total, null);
  assert.deepEqual(conflict.originIds, []);
  assert.ok(conflict.reasons.includes('conflicting_id'));
});


test('cross-owner overlap survives period or acceptance clipping and missing counts', () => {
  const a = interval(1, 100, 120, 0, 20);
  const b = interval(2, 110, 130, 10, 30);
  const disjoint = interval(3, 135, 145, 30, 36);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 90, ended: 150 });
  const evaluate = (first, period, cutoffs) => measureUsage([
    timed([first, b, disjoint], 'inclusive'), timed([first], 'exclusive'), timed([b, disjoint], 'exclusive'),
  ], period, cutoffs);
  for (const [first, period, cutoffs] of [
    [a, { start: 108, end: 145 }],
    [a, { start: 100, end: 125 }],
    [a, null, [150, 150, 125]],
    [{ ...a, before: c(null, 0) }, { start: 100, end: 145 }],
    [{ ...a, before: null }, { start: 100, end: 145 }],
    [{ ...a, before: undefined }, { start: 100, end: 145 }],
    [{ ...a, after: null }, { start: 100, end: 145 }],
  ]) {
    const [, childA, childB] = evaluate(first, period, cutoffs);
    assert.ok(childA.reasons.includes('overlap'));
    assert.ok(childB.reasons.includes('overlap'));
    assert.deepEqual(childA.originIds, []);
    const expected = period?.end === 145 ? 6 : null;
    assert.equal(childB.observed?.total ?? null, expected);
    assert.deepEqual(childB.originIds, expected ? [disjoint.id] : []);
  }
});

test('a verified generation ties different raw intervals across multiple owners', () => {
  const outer = interval(1, 120, 160, 0, 40);
  const inner = interval(2, 125, 153, 3, 33);
  const disjoint = interval(3, 170, 180, 41, 51);
  const point = (n, from, value) => ({ id: id(n), from, to: null, before: c(value, 0), after: null, sameGeneration: false });
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 115, ended: 185 });
  const tagged = row => ({ ...row, counterGeneration: id(999) });
  const evaluate = (peer, tag = tagged) => measureUsage([
    timed([outer, inner, point(4, 139, 17)].map(tag), 'inclusive'),
    timed([tag(outer), disjoint], 'exclusive'),
    timed([inner, peer].map(tag), 'inclusive'),
  ], { start: 115, end: 185 })[1];
  const conflict = evaluate(point(5, 139, 18));
  assert.equal(conflict.observed.total, 10);
  assert.deepEqual(conflict.originIds, [disjoint.id]);
  assert.equal(evaluate(point(5, 139, 18), row => row).observed.total, 50);
  for (const peer of [point(5, 139, 17), point(5, 161, 100)]) {
    const corresponding = evaluate(peer);
    assert.equal(corresponding.observed.total, 50);
    assert.deepEqual(corresponding.originIds, [outer.id, disjoint.id]);
  }
});


test('an excluded claimant can still establish that another allocation overlaps', () => {
  const a = interval(1, 100, 120, 0, 20);
  const b = interval(2, 110, 130, 10, 30);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 90, ended: 150 });
  const parent = timed([a, b], 'inclusive');
  const childA = timed([a], 'exclusive');
  const childB = timed([b], 'exclusive');
  const cut = measureUsage([parent, childA, childB], null, [150, 110, 150]);
  assert.ok(cut[2].reasons.includes('overlap'));
  assert.deepEqual(cut[2].originIds, []);
  const retry = measureUsage([parent, childA, childB, childA], { start: 100, end: 130 });
  assert.ok(retry[1].reasons.includes('conflicting_id'));
  assert.ok(retry[2].reasons.includes('overlap'));
  assert.deepEqual(retry[2].originIds, []);
});

test('overlapping intervals with different origins do not authorize propagation of counter values', () => {
  const early = interval(1, 110, 130, 0, 10);
  const later = interval(2, 150, 180, 50, 80);
  const bridge = interval(3, 125, 155, 7, 55);
  const peerInterval = interval(4, 120, 170, 5, 60);
  const peerPoint = { id: id(5), from: 165, to: null, before: c(45, 0), after: null, sameGeneration: false };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 200 });
  const evaluate = (parentBridge, competing) => measureUsage([
    timed([early, later, ...parentBridge], 'inclusive'),
    timed([early, peerInterval, peerPoint], 'inclusive'),
    timed([later], 'exclusive'),
    ...competing,
  ], { start: 150, end: 180 })[2];
  assert.equal(evaluate([], []).total.total, 30);
  assert.equal(evaluate([bridge], []).total.total, 30);
  const reset = interval(6, 132, 144, 100, 5, false);
  assert.equal(evaluate([bridge, reset], []).total.total, 30);
  const colliding = timed([interval(3, 185, 195, 80, 90)], 'exclusive');
  const detached = evaluate([bridge], [colliding]);
  assert.equal(detached.total.total, 30);
  assert.deepEqual(detached.originIds, [later.id]);
});


test('a cross-record endpoint conflict affects touching intervals but not later measurements', () => {
  const first = interval(1, 100, 120, 0, 20);
  const next = { ...interval(2, 120, 140, 20, 40), before: c(null, 0) };
  const independent = interval(3, 150, 160, 40, 45);
  const point = (from, before) => ({ id: id(4), from, to: null, before: c(before, 0), after: null, sameGeneration: false });
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 160 });
  const evaluate = observation => measureUsage([
    timed([first, next], 'inclusive'), timed([next, observation], 'inclusive'),
    timed([first, independent], 'exclusive'),
  ], { start: 100, end: 160 })[2];
  const conflict = evaluate(point(120, 25));
  assert.equal(conflict.observed.total, 5);
  assert.ok(conflict.reasons.includes('conflicting_id'));
  assert.deepEqual(conflict.originIds, [independent.id]);
  for (const consistent of [point(120, 20), point(121, 25)]) {
    const control = evaluate(consistent);
    assert.equal(control.observed.total, 25);
    assert.deepEqual(control.originIds, [first.id, independent.id]);
  }
});


test('an exact shared endpoint links adjacent observations even if continuity was locally disproved', () => {
  const shared = interval(1, 120, 150, 0, 30);
  const adjacent = interval(2, 150, 166, 30, 46);
  const independent = interval(3, 172, 182, 46, 56);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 190 });
  const evaluate = (from, input) => measureUsage([
    timed([shared, { id: id(4), from, to: null, before: c(input, 0), after: null, sameGeneration: false }], 'inclusive'),
    timed([shared, adjacent, independent], 'exclusive'),
  ], { start: 120, end: 182 })[1];
  const conflict = evaluate(150, 31);
  assert.equal(conflict.observed.total, 10);
  assert.deepEqual(conflict.originIds, [independent.id]);
  const interior = evaluate(149, 31);
  assert.equal(interior.observed.total, 26);
  assert.deepEqual(interior.originIds, [adjacent.id, independent.id]);
  assert.equal(evaluate(150, 30).observed.total, 56);
});

test('a refuted shared anchor does not carry contradictory evidence into a later interval', () => {
  const bridge = interval(1, 100, 150, 0, 50);
  const later = interval(2, 140, 170, 40, 70);
  const peerRange = interval(3, 110, 166, 10, 80);
  const independent = interval(4, 174, 180, 90, 96);
  const point = (n, from, value) => ({ id: id(n), from, to: null, before: c(value, 0), after: null, sameGeneration: false });
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 90, ended: 190 });
  const evaluate = (shared, value) => measureUsage([
    timed([...shared, point(5, 120, 20), later], 'inclusive'),
    timed([...shared, peerRange, point(6, 120, value), point(7, 160, 75)], 'inclusive'),
    timed([later, independent], 'exclusive'),
  ], { start: 140, end: 180 })[2];
  for (const valid of [evaluate([bridge], 21), evaluate([], 21)]) {
    assert.equal(valid.observed.total, 36);
    assert.deepEqual(valid.originIds, [later.id, independent.id]);
  }
  assert.equal(evaluate([bridge], 20).observed.total, 36);
});


test('a reset observation links exact endpoints across owners, including complementary counts', () => {
  const reset = { ...interval(1, 110, 130, 50, 0, false), after: c(null, 0) };
  const adjacent = interval(2, 130, 150, 20, 43);
  const later = interval(3, 160, 165, 43, 48);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 170 });
  const evaluate = parentRows => measureUsage([
    timed(parentRows, 'inclusive'), timed([reset, adjacent, later], 'exclusive'),
  ], { start: 130, end: 165 })[1];
  for (const input of [20, 30]) {
    const separatePoint = { id: id(4), from: 130, before: c(input, 0), sameGeneration: false };
    assert.equal(evaluate([reset, separatePoint]).observed.total, 28);
  }
  assert.equal(evaluate([{ ...reset, after: c(20, 0) }]).observed.total, 28);
  const conflict = evaluate([{ ...reset, after: c(30, 0) }]);
  assert.equal(conflict.observed.total, 5);
  assert.deepEqual(conflict.originIds, [later.id]);
});

test('inclusive observations cannot certify independence for unlabelled overlapping claims', () => {
  const key = id(901), original = interval(1, 110, 140, 0, 30);
  const tagged = { ...interval(2, 130, 160, 20, 50), counterGeneration: key };
  const claimant = { ...interval(3, 115, 125, 5, 15), counterGeneration: key };
  const tail = { ...interval(4, 170, 176, 0, 6), counterGeneration: id(903) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 180 });
  const evaluate = (parentRows, other) => measureUsage([timed(parentRows, 'inclusive'), timed([original], 'exclusive'),
    timed([other, tail], 'exclusive')], null).map(result => result.originIds);
  assert.deepEqual(evaluate([original, tagged], claimant), [[], [], [tail.id]]);
  for (const [rows, other] of [[[tagged], claimant], [[original, { ...tagged, from: 141 }], claimant],
    [[original, tagged], { ...claimant, counterGeneration: id(902) }]]) {
    assert.deepEqual(evaluate(rows, other), [[], [], [tail.id]]);
  }
});

test('copies check continuity against scoped readings and resets within their own shared original', () => {
  const original = interval(1, 110, 140, 0, 30), tail = { ...interval(2, 150, 156, 40, 46), counterGeneration: id(902) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 165 });
  const point = (n, value) => ({ id: id(n), from: 125, before: c(value, 0) });
  const reset = interval(5, 120, 125, 8, 13, false);
  for (const generation of [undefined, id(901)]) {
    const shared = { ...original, counterGeneration: generation };
    const evaluate = (left, right, isolated = []) => measureUsage([timed([shared, ...left], 'inclusive'),
      timed([shared, ...right], 'inclusive'), timed([shared, tail], 'exclusive'), timed(isolated, 'inclusive')], null)[2].originIds;
    assert.deepEqual(evaluate([point(3, 5)], [point(4, 15)]), [tail.id]);
    assert.deepEqual(evaluate([point(3, 5)], [point(4, 5)]), [shared.id, tail.id]);
    assert.deepEqual(evaluate([point(3, 5)], [], [point(4, 15)]), [shared.id, tail.id]);
    assert.deepEqual(evaluate([reset], []), [tail.id]);
    assert.deepEqual(evaluate([], [], [reset]), [shared.id, tail.id]);
    assert.deepEqual(evaluate([{ ...reset, id: 'invalid' }], []), [shared.id, tail.id]);
    assert.deepEqual(evaluate([{ ...reset, from: 141, to: 145 }], []), [shared.id, tail.id]);
  }
});

test('all claimant groups participate in overlap protection regardless of input order', () => {
  const a = interval(1, 100, 125, 0, 25);
  const b = interval(2, 120, 140, 20, 40);
  const conflicting = { id: id(3), from: 110, before: c(30, 0), sameGeneration: false };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 90, ended: 150 });
  const parent = timed([a, b], 'inclusive');
  const copies = [timed([a, conflicting], 'exclusive'), timed([a], 'exclusive')];
  for (const claimants of [copies, [...copies].reverse()]) {
    const counter = measureUsage([parent, ...claimants, timed([b], 'exclusive')], { start: 100, end: 140 })[3];
    assert.equal(counter.observed, null);
    assert.ok(counter.reasons.includes('overlap'));
    assert.deepEqual(counter.originIds, []);
  }
});

test('verified generation keys resolve overlaps and do not conflate distinct counters', () => {
  const a = { ...interval(1, 100, 125, 0, 25), counterGeneration: id(900) };
  const b = interval(2, 120, 140, 20, 40);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 90, ended: 150 });
  const period = { start: 100, end: 140 };
  const runA = timed([a], 'exclusive');
  const same = measureUsage([runA, timed([{ ...b, counterGeneration: id(900) }], 'exclusive')], period);
  assert.ok(same.every(result => result.observed === null && result.reasons.includes('overlap')));
  const distinct = measureUsage([runA, timed([{ ...b, counterGeneration: id(901) }], 'exclusive')], period);
  assert.equal(distinct[0].observed.total, 25);
  assert.equal(distinct[1].observed.total, 20);
  const omitted = { ...a, counterGeneration: null };
  const enriched = measureUsage([runA, timed([omitted], 'inclusive')], period);
  assert.equal(enriched[0].observed.total, 25);
  const disagreement = measureUsage([runA, timed([{ ...a, counterGeneration: id(901) }], 'inclusive')], period);
  assert.equal(disagreement[0].observed, null);
  assert.ok(disagreement[0].reasons.includes('conflicting_id'));
});


test('same-time endpoints at a reset are reconciled independently by verified generation', () => {
  const first = { ...interval(1, 110, 150, 100, 130), counterGeneration: id(901) };
  const later = { ...interval(2, 150, 195, 2, 13), counterGeneration: id(902) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 195 });
  const origin = timed([first, later], 'exclusive');
  const period = { start: 110, end: 195 };
  const reset = measureUsage([origin], period)[0];
  assert.equal(reset.total.total, 41);
  assert.deepEqual(reset.originIds, [first.id, later.id]);
  const fault = { id: id(3), from: 150, before: c(131, 0), counterGeneration: first.counterGeneration };
  const corrupted = measureUsage([origin, timed([fault], 'inclusive')], period)[0];
  assert.equal(corrupted.observed.total, 11);
  assert.deepEqual(corrupted.originIds, [later.id]);
  assert.equal(measureUsage([timed([first, { ...later, counterGeneration: first.counterGeneration }], 'exclusive')], period)[0].total, null);
});

test('reimporting an original point keeps its verified counter evidence', () => {
  const scoped = { ...interval(1, 120, 155, 0, 35), counterGeneration: id(901) };
  const independent = interval(2, 165, 175, 60, 70);
  const point = { id: id(3), from: 140, before: c(40, 0), counterGeneration: scoped.counterGeneration };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 180 });
  const primary = timed([scoped, independent], 'exclusive');
  const evidence = timed([point], 'inclusive');
  const period = { start: 120, end: 175 };
  for (const copies of [[], [evidence], [timed([{ ...point, counterGeneration: null }], 'inclusive')]]) {
    const observed = measureUsage([primary, ...copies, evidence], period)[0];
    assert.equal(observed.observed.total, 10);
    assert.deepEqual(observed.originIds, [independent.id]);
  }
  const otherCounter = timed([{ ...point, counterGeneration: id(902) }], 'inclusive');
  assert.equal(measureUsage([primary, otherCounter], period)[0].observed.total, 45);
});

test('completing a key on the same original does not duplicate its interval', () => {
  const row = { ...interval(1, 110, 150, 5, 25), counterGeneration: id(901) };
  const earlierCopy = { ...row, counterGeneration: null };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 150 });
  const period = { start: 110, end: 150 };
  for (const copies of [[row, earlierCopy], [earlierCopy, row]]) {
    const result = measureUsage([timed(copies)], period)[0];
    assert.equal(result.total.total, 20);
    assert.deepEqual(result.originIds, [row.id]);
  }
  const contradictory = { ...row, counterGeneration: id(902) };
  const rejected = measureUsage([timed([row, contradictory])], period)[0];
  assert.equal(rejected.observed, null);
  assert.ok(rejected.reasons.includes('conflicting_id'));
});


test('an original with conflicting values still supplies a verified interval for overlap detection', () => {
  const verified = row => ({ ...row, counterGeneration: id(901) });
  const recorded = verified(interval(1, 110, 130, 0, 20));
  const competing = verified(interval(2, 120, 140, 10, 30));
  const changed = { ...recorded, after: c(21, 0) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 140 });
  const period = { start: 110, end: 140 };
  for (const copies of [[recorded, changed], [changed, recorded]]) {
    const result = measureUsage([...copies.map(row => timed([row])), timed([competing])], period)[2];
    assert.equal(result.observed, null);
    assert.ok(result.reasons.includes('overlap'));
  }
  const differentPlacement = { ...changed, from: 111 };
  const detached = measureUsage([timed([recorded]), timed([differentPlacement]), timed([competing])], period)[2];
  assert.equal(detached.observed, null);
  assert.ok(detached.reasons.includes('overlap'));
});

test('a verified generation cannot decrease across disjoint reported intervals', () => {
  const verified = row => ({ ...row, counterGeneration: id(901) });
  const earlier = verified(interval(1, 110, 120, 0, 20));
  const later = verified(interval(2, 130, 140, 5, 15));
  const independent = { ...interval(3, 150, 160, 2, 9), counterGeneration: id(902) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 170 });
  const period = { start: 100, end: 170 };
  const dispute = measureUsage([timed([earlier, independent]), timed([later])], period);
  assert.equal(dispute[0].observed.total, 7);
  assert.deepEqual(dispute[0].originIds, [independent.id]);
  assert.equal(dispute[1].observed, null);
  const monotonic = { ...later, before: c(25, 0), after: c(35, 0) };
  const consistent = measureUsage([timed([earlier, independent]), timed([monotonic])], period);
  assert.equal(consistent[0].observed.total, 27);
  assert.equal(consistent[1].observed.total, 10);
});

test('a missing endpoint only obscures intervals that it might overlap', () => {
  const earlier = interval(1, 110, 120, 0, 20);
  const later = interval(2, 140, 150, 45, 55);
  const incomplete = { ...interval(3, 130, 160, 25, 70), to: null };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 170 });
  const result = measureUsage([timed([earlier, later, incomplete])], { start: 100, end: 170 })[0];
  assert.equal(result.total, null);
  assert.equal(result.observed.total, 20);
  assert.deepEqual(result.originIds, [earlier.id]);
});


test('start and end encodings of the same recorded point preserve its verified evidence', () => {
  const key = id(901);
  const disputed = { ...interval(1, 120, 155, 0, 35), counterGeneration: key };
  const independent = interval(2, 165, 175, 60, 70);
  const began = { id: id(3), from: 140, before: c(40, 0), counterGeneration: key };
  const ended = { id: id(3), to: 140, after: c(40, 0), counterGeneration: key };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 180 });
  const period = { start: 120, end: 175 };
  for (const points of [[began], [ended], [began, ended], [ended, began]]) {
    const records = points.map(point => timed([point], 'inclusive'));
    const result = measureUsage([timed([disputed, independent], 'exclusive'), ...records], period)[0];
    assert.equal(result.observed.total, 10);
    assert.deepEqual(result.originIds, [independent.id]);
  }
});

test('later regressions in the same generation remain visible after an earlier conflict', () => {
  const verified = row => ({ ...row, counterGeneration: id(901) });
  const first = verified(interval(1, 105, 110, 16, 18));
  const middle = verified(interval(2, 115, 120, 19, 20));
  const lower = verified(interval(3, 130, 140, 5, 15));
  const last = verified(interval(4, 150, 160, 16, 19));
  const independent = { ...interval(5, 162, 167, 2, 11), counterGeneration: id(902) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 175 });
  const period = { start: 100, end: 175 };
  const result = measureUsage([timed([first, middle, lower, last, independent])], period)[0];
  assert.equal(result.observed.total, 9);
  assert.deepEqual(result.originIds, [independent.id]);
  const monotonicLast = { ...last, before: c(21, 0), after: c(24, 0) };
  const retained = measureUsage([timed([first, middle, lower, monotonicLast, independent])], period)[0];
  assert.equal(retained.observed.total, 12);
  assert.deepEqual(retained.originIds, [last.id, independent.id]);
});


test('a covering inclusive interval cannot hide conflicting scoped increments', () => {
  const verified = row => ({ ...row, counterGeneration: id(901) });
  const earlier = verified(interval(1, 110, 120, 0, 20));
  const incompatible = verified(interval(2, 130, 140, 5, 15));
  const outer = verified(interval(3, 100, 150, 0, 35));
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 150 });
  const period = { start: 100, end: 150 };
  const evaluate = (later, cover) => measureUsage([
    timed([earlier], 'exclusive'), timed([later], 'exclusive'), ...cover,
  ], period);
  const inclusive = timed([outer], 'inclusive');
  for (const cover of [[], [inclusive]]) {
    assert.ok(evaluate(incompatible, cover).slice(0, 2).every(row => row.observed === null));
  }
  const consistent = { ...incompatible, before: c(25, 0), after: c(35, 0) };
  assert.deepEqual(evaluate(consistent, [inclusive]).slice(0, 2).map(row => row.observed.total), [20, 10]);
});


test('an independent counter remains usable when a different field conflicts at the same timestamp', () => {
  const key = id(901);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 180 });
  const independent = interval(2, 168, 178, 70, 78);
  const period = { start: 120, end: 180 };
  for (const [stable, disputed] of [['input', 'output'], ['output', 'input']]) {
    const later = {
      ...interval(1, 150, 164, 0, 0), counterGeneration: key,
      before: { [stable]: 20, [disputed]: 2 }, after: { [stable]: 34, [disputed]: 2 },
    };
    const point = (n, field, value) => ({ id: id(n), from: 140, before: { [field]: value }, counterGeneration: key });
    const anchors = [point(3, disputed, 0), point(4, disputed, 1)];
    const evaluate = witness => measureUsage([
      timed([later, independent], 'exclusive'), ...[witness, ...anchors].map(row => timed([row], 'inclusive')),
    ], period)[0];
    const inconsistent = evaluate(point(5, stable, 100));
    assert.equal(inconsistent.observed.total, 8);
    assert.deepEqual(inconsistent.originIds, [independent.id]);
    const consistent = evaluate(point(5, stable, 10));
    assert.equal(consistent.observed.total, 22);
    assert.deepEqual(consistent.originIds, [later.id, independent.id]);
  }
});


test('only a regression certain across disputed values constrains measured intervals', () => {
  const key = id(901);
  const range = (values, at, field, generation) => values.map((value, i) => ({
    id: id(i + 4), from: at, before: { [field]: value }, counterGeneration: generation,
  }));
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 170 });
  const independent = { ...interval(3, 141, 147, 2, 8), counterGeneration: id(902) };
  for (const field of ['input', 'output', 'cachedInput', 'reasoning']) {
    const row = (before, after) => {
      const counts = n => ({ input: n, output: n, [field]: n });
      return { ...interval(1, 120, 130, 0, 0), before: counts(before), after: counts(after), counterGeneration: key };
    };
    const evaluate = (current, points) => {
      const records = [timed([current, independent], 'exclusive'), ...points.map(point => timed([point], 'inclusive'))];
      const p = prepareUsage(records);
      return p.measure({ start: 120, end: 150 })[0].originIds;
    };
    for (const [at, lower, upper] of [[110, 10, 15], [140, 35, 40]]) {
      const points = range([20, 30], at, field, key);
      for (const order of [points, points.toReversed()]) {
        assert.deepEqual(evaluate(row(lower, upper), order), [independent.id]);
        assert.deepEqual(evaluate(row(25, 25), order), [id(1), independent.id]);
      }
      assert.deepEqual(evaluate(row(lower, upper), range([20, 30], at, field, id(903))), [id(1), independent.id]);
      assert.deepEqual(evaluate(row(lower, upper), range([20, 30], at, field, undefined)), [id(1), independent.id]);
      const compatible = at === 110 ? lower : upper;
      const third = range([20, 30, compatible], at, field, key);
      for (const order of [third, third.toReversed()]) {
        assert.deepEqual(evaluate(row(lower, upper), order), [id(1), independent.id]);
      }
    }
  }
});

test('disputed paired readings constrain the remainder only as far as all candidates support', () => {
  const key = id(901);
  for (const [total, inner] of [['input', 'cachedInput'], ['output', 'reasoning']]) {
    const values = (t, n) => ({ [total]: t, [inner]: n });
    const counts = (t, n) => ({ input: 0, output: 0, ...values(t, n) });
    const view = (at, start, witnesses) => {
      const row = { ...interval(1, 120, 130, 0, 0), counterGeneration: key,
        before: counts(...start), after: counts(start[0] + 2, start[1] + 2) };
      const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 170 });
      return measureUsage([timed([row], 'exclusive'), ...witnesses.map((reading, i) =>
        timed([{ id: id(i + 2), from: at, before: values(...reading), counterGeneration: key }], 'inclusive'))],
      { start: 120, end: 130 })[0];
    };
    // Neither the total, subcount nor remainder alone proves regression.
    assert.deepEqual(view(110, [2, 1], [[2, 0], [3, 2]]).originIds, [id(1)]);
    const earlier = [[20, 10], [30, 18]];
    assert.deepEqual(view(110, [40, 32], earlier).originIds, []);
    assert.deepEqual(view(110, [40, 29], earlier).originIds, [id(1)]);
    assert.deepEqual(view(110, [40, 32], [...earlier, [30, null]]).originIds, []);
    for (const witnesses of [[...earlier, [35, null]], [[35, null], ...earlier]]) {
      assert.deepEqual(view(110, [40, 39], witnesses).originIds, [id(1)]);
    }
    assert.deepEqual(view(110, [10, 5], [...earlier, [null, 0]]).originIds, [id(1)]);
    const later = [[80, 75], [90, 84]];
    assert.deepEqual(view(140, [40, 32], later).originIds, []);
    assert.deepEqual(view(140, [40, 35], later).originIds, [id(1)]);
    assert.deepEqual(view(140, [40, 32], [...later, [null, 90]]).originIds, [id(1)]);
  }
});

test('a missing generation key alone cannot justify different values at a local boundary', () => {
  const first = interval(1, 110, 130, 0, 20);
  const later = interval(2, 130, 150, 0, 10);
  const key = id(901);
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 150 });
  const period = { start: 110, end: 150 };
  for (const rows of [[{ ...first, counterGeneration: key }, later], [first, { ...later, counterGeneration: key }]]) {
    const result = measureUsage([timed(rows)], period)[0];
    assert.equal(result.total, null);
    assert.deepEqual(result.originIds, []);
  }
  const consistent = [{ ...first, counterGeneration: key }, { ...later, before: c(20, 0), after: c(30, 0) }];
  assert.equal(measureUsage([timed(consistent)], period)[0].total.total, 30);
});

test('verified coordinates preserve conflicting original endpoint evidence for neighboring intervals', () => {
  const key = id(901);
  const first = { ...interval(1, 110, 130, 0, 20), counterGeneration: key };
  const later = { ...interval(2, 130, 150, 20, 40), counterGeneration: key };
  const copy = { ...first, after: c(21, 0) };
  const independent = interval(3, 155, 162, 60, 67);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 105, ended: 170 });
  const period = { start: 130, end: 162 };
  const evaluate = row => measureUsage([
    timed([first], 'inclusive'), timed([row], 'inclusive'), timed([later, independent], 'exclusive'),
  ], period)[2];
  const disputed = evaluate(copy);
  assert.equal(disputed.observed.total, 7);
  assert.deepEqual(disputed.originIds, [independent.id]);
  assert.equal(evaluate(first).observed.total, 27);
});

test('an out-of-window copy does not revoke verified coordinates used for overlap protection', () => {
  const a = interval(1, 110, 130, 0, 20);
  const b = interval(2, 120, 140, 10, 30);
  const timed = (rows, scope, started = 105) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended: 145 });
  const parent = timed([a, b], 'inclusive');
  const childA = timed([a], 'exclusive');
  const childB = timed([b], 'exclusive');
  const outOfWindow = timed([a], 'inclusive', 131);
  const period = { start: 105, end: 145 };
  for (const records of [[parent, childA, childB], [outOfWindow, parent, childA, childB], [parent, childA, outOfWindow, childB]]) {
    const allocation = measureUsage(records, period).at(-1);
    assert.equal(allocation.observed, null);
    assert.ok(allocation.reasons.includes('overlap'));
  }
  assert.equal(measureUsage([outOfWindow, childB], period)[1].observed.total, 20);
});


test('a numeric contradiction in an untagged parent leaves verified overlap placement intact', () => {
  const a = interval(1, 110, 150, 0, 40);
  const b = interval(2, 125, 145, 15, 35);
  const independent = interval(3, 160, 170, 41, 51);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 105, ended: 175 });
  const parent = (...supplementary) => timed([a, b, ...supplementary], 'inclusive');
  const childB = timed([b, independent], 'exclusive');
  const point = { id: id(4), from: 150, before: c(41, 0) };
  const duplicate = { ...a, after: c(41, 0) };
  const period = { start: 105, end: 175 };
  for (const inclusive of [parent(), parent(point), parent(duplicate)]) {
    const result = measureUsage([inclusive, timed([a], 'exclusive'), childB], period)[2];
    assert.equal(result.observed.total, 10);
    assert.deepEqual(result.originIds, [independent.id]);
    assert.ok(result.reasons.includes('overlap'));
  }
  assert.deepEqual(measureUsage([timed([a], 'exclusive'), childB], period)[1].originIds, [independent.id]);
});


test('generation metadata cannot turn an unplaced cumulative interval into a point', () => {
  const key = id(901);
  const spanning = { ...interval(1, 110, 160, 0, 50), counterGeneration: key };
  const partial = {
    id: id(2), from: 125, before: c(15, 0), to: null, after: c(30, 0), counterGeneration: key,
  };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 160 });
  const period = { start: 110, end: 160 };
  for (const incomplete of [partial, { ...partial, counterGeneration: null },
    { ...partial, after: null, sameGeneration: true }]) {
    const result = measureUsage([timed([spanning, incomplete])], period)[0];
    assert.equal(result.total, null);
    assert.deepEqual(result.originIds, []);
  }
  const point = { ...partial, after: null };
  const covered = measureUsage([timed([spanning, point])], period)[0];
  assert.equal(covered.total.total, 50);
  assert.deepEqual(covered.originIds, [spanning.id]);
});

test('complementary counts at a local endpoint constrain the subsequent interval', () => {
  const key = id(901);
  const first = { ...interval(1, 110, 130, 0, 10), after: c(10, 0, 8) };
  const later = { ...interval(2, 130, 150, 10, 15), before: c(10, 0, null), after: c(15, 0, 5) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 150 });
  const period = { start: 110, end: 150 };
  for (const rows of [[{ ...first, counterGeneration: key }, later], [first, { ...later, counterGeneration: key }]]) {
    const result = measureUsage([timed(rows)], period)[0];
    assert.equal(result.total, null);
    assert.ok(!result.originIds.includes(later.id));
    const normalized = { ...rows[1], after: c(15, 0, 10) };
    assert.equal(measureUsage([timed([rows[0], normalized])], period)[0].total.total, 15);
  }
});

test('a shared original end can corroborate the next interval without linking their ranges', () => {
  const shared = { ...interval(1, 110, 130, 0, 10), after: c(10, 0, null) };
  const next = { ...interval(2, 130, 150, 10, 15), before: c(10, 0, null), after: c(15, 0, 5) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 150 });
  const period = { start: 130, end: 150 };
  const evaluate = cached => measureUsage([
    timed([shared, { id: id(3), from: 130, before: c(10, 0, cached) }], 'inclusive'),
    timed([shared, next], 'exclusive'),
  ], period)[1];
  assert.deepEqual(evaluate(8).originIds, []);
  assert.deepEqual(evaluate(3).originIds, [next.id]);
});


test('a shared untagged point does not merge distinct reset generations across records', () => {
  const first = { ...interval(1, 120, 145, 100, 120), counterGeneration: id(901) };
  const later = { ...interval(2, 145, 168, 2, 12), counterGeneration: id(902) };
  const independent = { ...interval(3, 170, 177, 33, 40), counterGeneration: id(903) };
  const atStart = { id: id(4), from: 145, before: { output: 0 } };
  const atEnd = { id: id(4), to: 145, after: { output: 0 } };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 115, ended: 180 });
  const period = { start: 120, end: 180 };
  const evaluate = second => measureUsage([timed([first, atStart]), timed([atEnd, second, independent])], period);
  const ambiguous = evaluate(later);
  assert.equal(ambiguous[0].observed.total, 20);
  assert.deepEqual(ambiguous[0].originIds, [first.id]);
  assert.equal(ambiguous[1].observed.total, 17);
  assert.deepEqual(ambiguous[1].originIds, [later.id, independent.id]);
  const conflict = evaluate({ ...later, counterGeneration: first.counterGeneration });
  assert.equal(conflict[0].observed, null);
  assert.equal(conflict[1].observed.total, 7);
});


test('a known endpoint can constrain its verified generation when the other timestamp is missing', () => {
  const key = id(901);
  const scoped = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 150 });
  const period = { start: 110, end: 140 };
  const evaluate = partial => measureUsage([timed([scoped], 'exclusive'), timed([partial], 'inclusive')], period)[0];
  const missingEnd = { id: id(2), from: 120, before: c(25, 0), after: c(35, 0), sameGeneration: true, counterGeneration: key };
  const missingStart = { id: id(3), to: 120, before: c(15, 0), after: c(25, 0), sameGeneration: true, counterGeneration: key };
  for (const partial of [missingEnd, missingStart]) {
    const conflict = evaluate(partial);
    assert.equal(conflict.total, null);
    assert.deepEqual(conflict.originIds, []);
    const independent = evaluate({ ...partial, counterGeneration: id(902) });
    assert.equal(independent.total.total, 20);
  }
});

test('one measured side with two clocks attests only that reading without continuity', () => {
  const key = id(901);
  const observed = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const independent = { ...interval(3, 143, 149, 0, 6), counterGeneration: id(902) };
  const timed = (rows, scope = 'exclusive') => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 150 });
  const view = (records, period = { start: 110, end: 150 }) => prepareUsage([timed([observed, independent]), ...records]).measure(period)[0];
  for (const [known, other] of [['before', 'after'], ['after', 'before']]) {
    const point = { id: id(2), from: 120, to: 135, [known]: c(25, 0), counterGeneration: key };
    const parent = row => timed([row], 'inclusive');
    for (const partial of [point, { ...point, [other]: null }, { ...point, [other]: { input: null, reasoning: null } }]) {
      const mismatch = view([parent(partial)]);
      assert.deepEqual(mismatch.originIds, [independent.id]);
      assert.ok(mismatch.reasons.includes('discontinuity'));
    }
    for (const neutral of [{ ...point, [known]: c(15, 0) }, { ...point, [known]: {} },
      { ...point, [other]: c(35, 0) }, { ...point, [known]: { input: '25' } },
      { ...point, counterGeneration: undefined }, { ...point, counterGeneration: id(903) },
      { ...point, counterGeneration: 'bad' }, { ...point, id: 'invalid' }, { ...point, sameGeneration: false }]) {
      assert.deepEqual(view([parent(neutral)]).originIds, [observed.id, independent.id]);
    }
    for (const invalidSide of [c(1, 0, 2), { input: 'malformed', output: 0 }]) {
      const partial = { ...point, [other]: invalidSide };
      const outsideOther = known === 'before' ? { ended: 130 } : { started: 125 };
      for (const source of [parent(partial), { ...parent(partial), ...outsideOther }]) {
        assert.deepEqual(view([source]).originIds, [independent.id]);
        assert.ok(view([source]).reasons.includes('discontinuity'));
      }
      assert.deepEqual(view([parent({ ...partial, counterGeneration: id(903) })]).originIds, [observed.id, independent.id]);
      assert.deepEqual(view([parent({ ...partial, [known]: c(15, 0) })]).originIds, [observed.id, independent.id]);
      assert.deepEqual(view([parent({ ...partial, sameGeneration: false })]).originIds, [observed.id, independent.id]);
    }
    const outside = known === 'before' ? { started: 121 } : { ended: 134 };
    const untrusted = { ...parent(point), usage: { ...parent(point).usage, source: 'invalid' } };
    for (const invalid of [{ ...parent(point), ...outside }, untrusted]) {
      assert.deepEqual(view([invalid]).originIds, [observed.id, independent.id]);
    }
    const onlyKnownInside = known === 'before' ? { ended: 132 } : { started: 123 };
    assert.deepEqual(view([{ ...parent(point), ...onlyKnownInside }]).originIds, [independent.id]);
    const contrarySide = { id: point.id, from: point.from, to: point.to, [other]: c(5, 0), counterGeneration: id(903) };
    for (const witnesses of [[point, contrarySide], [contrarySide, point]]) {
      assert.deepEqual(view(witnesses.map(parent)).originIds, [independent.id]);
    }
    const withoutReading = { ...point, [known]: {} };
    // The empty endpoint must not carry the value of an unrelated local point to G.
    const nearEmpty = { id: id(4), from: known === 'before' ? 135 : 120, before: c(35, 0) };
    assert.deepEqual(view([timed([{ ...point, [known]: c(15, 0) }, nearEmpty], 'inclusive')]).originIds, [observed.id, independent.id]);
    assert.deepEqual(view([parent(withoutReading), parent({ ...point, counterGeneration: undefined })]).originIds,
      [observed.id, independent.id]);
  }
});

test('an unkeyed supplemental point is evidence and occupies no interval', () => {
  const row = interval(1, 110, 140, 0, 30);
  const point = { id: id(2), from: 125, before: c(15, 0) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 140 });
  const period = { start: 110, end: 140 };
  const verified = measureUsage([timed([row, point])], period)[0];
  assert.equal(verified.total.total, 30);
  assert.deepEqual(verified.originIds, [row.id]);
  const inconsistent = measureUsage([timed([row, { ...point, before: c(40, 0) }])], period)[0];
  assert.equal(inconsistent.total, null);
  assert.deepEqual(inconsistent.originIds, []);
});


test('partial interval copies can supply a verified endpoint even if one copy omits the generation key', () => {
  const key = id(901);
  const scoped = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const only = interval(2, 150, 160, 40, 50);
  const partial = { id: id(3), from: 120, before: c(25, 0), after: c(50, 0), sameGeneration: true, counterGeneration: key };
  const omitted = { ...partial, counterGeneration: null };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 170 });
  const period = { start: 110, end: 160 };
  for (const copies of [[partial], [partial, omitted], [omitted, partial]]) {
    const result = measureUsage([
      timed([scoped, only], 'exclusive'), ...copies.map(row => timed([row], 'inclusive')),
    ], period)[0];
    assert.equal(result.observed.total, 10);
    assert.deepEqual(result.originIds, [only.id]);
  }
});

test('a boundary with two generations cannot be narrowed by a different record seeing one of them', () => {
  const first = { ...interval(1, 110, 130, 0, 20), counterGeneration: id(901) };
  const later = { ...interval(2, 130, 150, 0, 10), counterGeneration: id(902) };
  const point = { id: id(3), to: 130, after: { output: 0 } };
  const ambiguous = { id: id(4), from: 130, before: { input: 0 } };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 160 });
  const period = { start: 110, end: 150 };
  const child = timed([first, point], 'exclusive');
  const evaluate = rows => measureUsage([timed(rows, 'inclusive'), child], period)[1];
  assert.equal(evaluate([first, later, point, ambiguous]).observed.total, 20);
  assert.equal(evaluate([first, point, ambiguous]).observed, null);
});


test('conflict in the untimed value of an incomplete original does not erase its verified endpoint', () => {
  const key = id(901);
  const scoped = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const only = interval(2, 150, 160, 40, 48);
  const partial = { id: id(3), from: 120, before: c(25, 0), after: c(35, 0), sameGeneration: true, counterGeneration: key };
  const copy = { ...partial, after: c(36, 0) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 170 });
  const period = { start: 110, end: 160 };
  for (const evidence of [[partial], [partial, copy], [copy, partial]]) {
    const result = measureUsage([
      timed([scoped, only], 'exclusive'), ...evidence.map(row => timed([row], 'inclusive')),
    ], period)[0];
    assert.equal(result.observed.total, 8);
    assert.deepEqual(result.originIds, [only.id]);
  }
});


test('a dated counter reading can identify its generation independently of the missing side', () => {
  const key = id(901), observed = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const other = { ...interval(2, 145, 151, 0, 6), counterGeneration: id(902) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 160 });
  for (const side of ['start', 'end']) {
    const endpoint = (value, generation) => ({ id: id(3), counterGeneration: generation,
      ...(side === 'start' ? { from: 120, before: c(value, 0), after: c(26, 0) }
        : { to: 120, after: c(value, 0), before: c(26, 0) }) });
    const evaluate = (...copies) => measureUsage([timed([observed, other], 'exclusive'),
      ...copies.map(copy => timed([copy], 'inclusive'))], null)[0].originIds;
    assert.deepEqual(evaluate(endpoint(25, key)), [other.id]);
    assert.deepEqual(evaluate(endpoint(10, key)), [observed.id, other.id]);
    assert.deepEqual(evaluate(endpoint(10, key), endpoint(25)), [other.id]);
    assert.deepEqual(evaluate({ ...endpoint(25, key), sameGeneration: false }), [observed.id, other.id]);
    const clock = side === 'start' ? 'from' : 'to';
    const at120 = endpoint(10, key), at130 = { ...endpoint(25, key), [clock]: 130 };
    for (const copies of [[at120, at130], [at130, at120]]) {
      // A disputed location remains a risk at every directly reported coordinate.
      assert.deepEqual(evaluate(...copies), [other.id]);
      assert.deepEqual(evaluate(...copies, { ...at120, sameGeneration: true }), [other.id]);
      const confirmed130 = { ...at130, sameGeneration: true,
        [side === 'start' ? 'before' : 'after']: c(null, 0) };
      assert.deepEqual(evaluate(...copies, confirmed130), [other.id]);
    }
    assert.deepEqual(evaluate(at120, { ...at130, id: id(4) }), [other.id]);
    assert.deepEqual(evaluate(at120, endpoint(25, key)), [other.id]);
  }
});

test('an invalid opposite snapshot cannot suppress a known endpoint on a verified generation', () => {
  const key = id(901);
  const scoped = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const malformed = { ...interval(2, 120, 145, 25, 30), after: c(30, 0, 31), counterGeneration: key };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 150 });
  const period = { start: 110, end: 140 };
  const evaluate = row => measureUsage([timed([scoped], 'exclusive'), timed([row], 'inclusive')], period)[0];
  assert.equal(evaluate(malformed).observed, null);
  assert.equal(evaluate({ ...malformed, counterGeneration: id(902) }).observed.total, 20);
});

test('a partial exclusive claim bounds its unknown side by its own trial window', () => {
  const key = id(901);
  const complete = { ...interval(1, 110, 140, 0, 30), counterGeneration: key };
  const withStart = { id: id(2), from: 120, before: c(10, 0), sameGeneration: true, counterGeneration: key };
  const withEnd = { id: id(3), to: 130, after: c(20, 0), sameGeneration: true, counterGeneration: key };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 170 });
  const period = { start: 110, end: 165 };
  const evaluate = partial => measureUsage([timed([complete]), timed([partial])], period)[0];
  for (const claim of [withStart, withEnd]) {
    const overlap = evaluate(claim);
    assert.equal(overlap.observed, null);
    assert.ok(overlap.reasons.includes('overlap'));
    assert.equal(evaluate({ ...claim, counterGeneration: id(902) }).observed.total, 30);
  }
  assert.equal(evaluate({ ...withStart, from: 145, before: c(35, 0) }).observed.total, 30);
  assert.equal(evaluate({ ...withEnd, to: 105, after: c(0, 0) }).observed.total, 30);
  const tail = { ...interval(4, 160, 166, 0, 6), counterGeneration: id(903) };
  const view = claim => measureUsage([timed([complete]), timed([claim]), timed([tail])], null).map(row => row.originIds);
  for (const claim of [{ ...withStart, sameGeneration: undefined, after: c(60, 0) },
    { ...withEnd, sameGeneration: undefined, before: c(0, 0) }]) {
    const remaining = claim.from ? [] : [tail.id];
    assert.deepEqual(view(claim), [[], [], remaining]);
    const separated = claim.from ? { ...claim, from: 140, before: c(30, 0) } : { ...claim, to: 110, after: c(0, 0) };
    assert.deepEqual(view(separated), [[complete.id], [], remaining]);
    for (const variant of [{ counterGeneration: id(902) }, { sameGeneration: false }]) {
      assert.deepEqual(view({ ...claim, ...variant }), [[], [], remaining]);
    }
  }
});


test('a malformed generation cannot borrow the key of a verified copy', () => {
  const key = id(901);
  const candidate = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const independent = interval(2, 150, 160, 40, 48);
  const sources = [
    { id: id(3), from: 120, before: c(10, 0), after: c(30, 0), sameGeneration: true, counterGeneration: key },
    { ...interval(4, 120, 145, 10, 30), counterGeneration: key },
  ];
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 170 });
  const period = { start: 110, end: 160 };
  for (const genuine of sources) {
    const evaluate = counterGeneration => measureUsage([
      timed([candidate, independent], 'exclusive'),
      timed([genuine], 'inclusive'),
      timed([{ ...genuine, before: c(25, 0), counterGeneration }], 'inclusive'),
    ], period)[0];
    const invalid = evaluate('malformed');
    assert.equal(invalid.observed.total, 28);
    assert.deepEqual(invalid.originIds, [candidate.id, independent.id]);
    const omitted = evaluate(null);
    assert.equal(omitted.observed.total, 8);
    assert.deepEqual(omitted.originIds, [independent.id]);
  }
});


test('a point inside the only verified local generation constrains the interval', () => {
  const verified = { ...interval(1, 110, 140, 0, 20), counterGeneration: id(901) };
  const point = { id: id(2), from: 125, before: c(25, 0) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 150 });
  const period = { start: 110, end: 140 };
  assert.equal(measureUsage([timed([verified, point])], period)[0].observed, null);
  const consistent = { ...point, before: c(15, 0) };
  assert.equal(measureUsage([timed([verified, consistent])], period)[0].total.total, 20);
  const distinct = { ...consistent, counterGeneration: id(902) };
  for (const inside of [distinct, { ...point, counterGeneration: id(902) }]) {
    const mismatch = measureUsage([timed([verified, inside])], period)[0];
    assert.equal(mismatch.observed, null);
    assert.ok(mismatch.reasons.includes('discontinuity'));
  }
  for (const neutral of [{ ...consistent, counterGeneration: id(901) }, { ...distinct, from: 110 }, { ...distinct, from: 140 },
    { ...distinct, from: 145 }, { ...distinct, id: 'invalid' }, { ...distinct, counterGeneration: 'invalid' }]) {
    assert.deepEqual(measureUsage([timed([verified, neutral])], period)[0].originIds, [verified.id]);
  }
  assert.equal(measureUsage([timed([verified]), timed([distinct])], period)[0].total.total, 20);
});

test('a point needs a measured counter to attest its generation at the original position', () => {
  const g = id(901), h = id(902);
  const range = { ...interval(1, 110, 140, 100, 130), counterGeneration: g };
  const tail = { ...interval(2, 145, 161, 0, 16), counterGeneration: id(903) };
  const timed = (rows, scope = 'exclusive') => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 165 });
  const evaluate = (inside, others = []) => {
    const owner = timed([range, ...inside, tail]);
    const records = [owner, ...others.map(row => timed([row], 'inclusive'))];
    const prepared = prepareUsage(records);
    const report = prepared.measureWithEvidence({ start: 105, end: 165 });
    assert.deepEqual(prepared.measureWithEvidence(null, records.map(() => 165)), report);
    assert.deepEqual(report.positiveRunIndices, new Set([0]));
    return report.rows[0];
  };
  for (const [clock, side] of [['from', 'before'], ['to', 'after']]) {
    const position = { id: id(3), [clock]: 124, counterGeneration: h };
    for (const empty of [position, { ...position, [side]: {} }, { ...position, [side]: c(null, null, null, null) }]) {
      const local = evaluate([empty, empty], [empty]);
      assert.equal(local.observed.total, 46);
      assert.deepEqual(local.originIds, [range.id, tail.id]);
      assert.ok(local.reasons.includes('invalid_row'));
      assert.ok(!local.reasons.includes('discontinuity'));
      assert.ok(!local.reasons.includes('conflicting_id'));
      const unkeyed = { ...position, counterGeneration: undefined, [side]: { input: 115 } };
      for (const [inside, source] of [[unkeyed, empty], [empty, { ...unkeyed, counterGeneration: h }]]) {
        const shared = evaluate([inside], [source]);
        assert.equal(shared.observed.total, 46);
        assert.deepEqual(shared.originIds, [range.id, tail.id]);
        assert.ok(shared.reasons.includes('conflicting_id'));
        assert.ok(!shared.reasons.includes('discontinuity'));
      }
    }
    for (const field of ['input', 'output', 'cachedInput', 'reasoning']) {
      const measured = evaluate([{ ...position, [side]: { [field]: 0 } }]);
      assert.equal(measured.observed.total, 16);
      assert.deepEqual(measured.originIds, [tail.id]);
      assert.ok(measured.reasons.includes('discontinuity'));
    }
  }
});

test('a refuted original cannot certify its endpoints by reimporting its continuity assertion', () => {
  const g = id(901), h = id(902);
  const refuted = { ...interval(1, 110, 140, 100, 130), counterGeneration: g };
  const point = { id: id(2), from: 124, before: c(8, 0), counterGeneration: h };
  const subsequent = { ...interval(3, 151, 163, 20, 26), counterGeneration: g };
  const tail = { ...interval(4, 165, 174, 0, 9), counterGeneration: id(903) };
  const timed = (rows, scope = 'exclusive') => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 175 });
  const evaluate = (source, others, target = subsequent, expected = [target.id, tail.id]) => {
    const after = timed([target, tail]);
    for (const records of [[timed(source), ...others, after], [after, ...others.toReversed(), timed(source)]]) {
      const prepared = prepareUsage(records);
      const daily = prepared.measure({ start: 100, end: 175 }), accepted = prepared.measure(null, records.map(() => 175));
      assert.deepEqual(daily, accepted);
      assert.deepEqual(daily[records.indexOf(after)].originIds, expected);
    }
  };
  for (const copies of [[], [timed([refuted], 'inclusive')], [timed([{ ...refuted, counterGeneration: undefined }], 'inclusive')]]) {
    evaluate([refuted, point], copies);
    evaluate([refuted, point, { id: id(5), from: 119, before: c(112, 0), counterGeneration: g }], copies, subsequent, [tail.id]);
    evaluate([refuted, point, { id: id(5), from: 110, before: { output: 0 }, counterGeneration: g }], copies);
  }
  for (const [clock, side, at] of [['from', 'before', 110], ['to', 'after', 140]]) {
    const witness = { id: refuted.id, [clock]: at, [side]: c(at - 10, 0), sameGeneration: true, counterGeneration: g };
    // A partial claim disputing the original may guard the timestamp, not a remote value.
    evaluate([refuted, point], [timed([witness], 'inclusive')], subsequent);
    evaluate([refuted, point], [timed([{ ...witness, id: id(8) }], 'inclusive')], subsequent, [tail.id]);
    evaluate([refuted, point], [timed([{ ...witness, [clock]: at + 1, [side]: { output: 0 } }], 'inclusive')]);
    evaluate([refuted, point], [timed([{ ...witness, [side]: {} }], 'inclusive')]);
  }
  const sameStart = { id: refuted.id, from: 110, before: { output: 0 }, sameGeneration: true, counterGeneration: g };
  // The witness only measures output. It cannot supply an input value from the refuted copy.
  evaluate([refuted, point], [timed([sameStart], 'inclusive')], subsequent);
  evaluate([{ ...refuted, before: c(100, 0, 101) }, point], [timed([sameStart], 'inclusive')]);
  const reset = interval(7, 120, 125, 8, 13, false);
  evaluate([refuted, reset], [timed([refuted], 'inclusive')]);
  evaluate([refuted, reset, { id: id(5), from: 119, before: c(112, 0), counterGeneration: g }],
    [], subsequent, [tail.id]);
  for (const neutral of [{ ...reset, id: 'bad' }, { ...reset, from: 90, to: 95 },
    { ...reset, from: 140, to: 145, before: refuted.after }]) {
    evaluate([refuted, neutral], [], subsequent, [tail.id]);
  }
  evaluate([refuted, { ...reset, from: 140, to: 145 }], [], subsequent);
  // Its measured placement still withholds overlapping exclusive claims.
  evaluate([refuted, point], [], { ...interval(6, 115, 125, 2, 7), counterGeneration: g }, [tail.id]);
});

test('disagreement on generation cannot remove a verified interval from overlap protection', () => {
  const first = { ...interval(1, 110, 130, 0, 20), counterGeneration: id(901) };
  const dispute = { ...first, counterGeneration: id(902) };
  const claimant = interval(2, 120, 140, 10, 30);
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 150 });
  const period = { start: 105, end: 145 };
  const evaluate = key => measureUsage([
    timed([first]), timed([dispute]), timed([{ ...claimant, counterGeneration: key }]),
  ], period)[2];
  for (const key of [first.counterGeneration, dispute.counterGeneration]) {
    const overlap = evaluate(key);
    assert.equal(overlap.observed, null);
    assert.ok(overlap.reasons.includes('overlap'));
  }
  assert.ok(evaluate(id(903)).reasons.includes('overlap'));
});


test('a locally disproved interval cannot assign its generation to an internal point', () => {
  const key = id(901);
  const inconsistent = { ...interval(1, 120, 145, 25, 10), counterGeneration: key };
  const consistent = { ...inconsistent, after: c(30, 0) };
  const point = { id: id(2), from: 135, before: c(80, 0) };
  const target = { ...interval(3, 160, 175, 45, 55), counterGeneration: key };
  const independent = { ...interval(4, 178, 185, 0, 7), counterGeneration: id(902) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 190 });
  const period = { start: 115, end: 190 };
  const evaluate = (range, observation) => measureUsage([
    timed([range, observation], 'inclusive'), timed([target, independent], 'exclusive'),
  ], period)[1];
  const rejected = evaluate(inconsistent, point);
  assert.equal(rejected.observed.total, 17);
  assert.deepEqual(rejected.originIds, [target.id, independent.id]);
  assert.equal(evaluate(inconsistent, { ...point, counterGeneration: key }).observed.total, 7);
  assert.equal(evaluate(consistent, point).observed.total, 17);
});

test('a disputed point cannot certify that a local contradiction belongs to another generation', () => {
  const point = { id: id(1), from: 130, before: c(50, 0) };
  const scoped = { ...interval(2, 110, 150, 0, 30), counterGeneration: id(903) };
  const later = { ...interval(3, 155, 165, 30, 39), counterGeneration: scoped.counterGeneration };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 105, ended: 170 });
  const period = { start: 110, end: 165 };
  const first = { ...point, counterGeneration: id(901) };
  const second = { ...point, counterGeneration: id(902) };
  const evaluate = witnesses => measureUsage([
    timed([scoped, point, later], 'exclusive'), ...witnesses.map(row => timed([row], 'inclusive')),
  ], period)[0];
  for (const copies of [[first, second], [second, first]]) {
    const observed = evaluate(copies);
    assert.equal(observed.observed.total, 9);
    assert.deepEqual(observed.originIds, [later.id]);
    assert.ok(observed.reasons.includes('discontinuity'));
  }
  // Both matching copies certify the point in the claimant's own trial.
  assert.deepEqual(evaluate([first, first]).originIds, [later.id]);
  assert.deepEqual(evaluate([]).originIds, [later.id]);
});


test('a known interior contradiction also disproves local generation coverage', () => {
  const key = id(901);
  const range = { ...interval(1, 120, 145, 25, 45), counterGeneration: key };
  const conflicting = { id: id(2), from: 130, before: c(60, 0), counterGeneration: key };
  const unknown = { id: id(3), from: 135, before: c(80, 0) };
  const target = { ...interval(4, 160, 175, 60, 75), counterGeneration: key };
  const independent = { ...interval(5, 178, 185, 0, 7), counterGeneration: id(902) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 190 });
  const period = { start: 115, end: 190 };
  const evaluate = point => measureUsage([
    timed([range, conflicting, point], 'inclusive'), timed([target, independent], 'exclusive'),
  ], period)[1];
  const rejected = evaluate(unknown);
  assert.equal(rejected.observed.total, 22);
  assert.deepEqual(rejected.originIds, [target.id, independent.id]);
  assert.equal(evaluate({ ...unknown, counterGeneration: key }).observed.total, 7);
});


test('a partially dated copy cannot revoke a confirmed interval position', () => {
  const key = id(901);
  const a = { ...interval(1, 110, 140, 0, 30), counterGeneration: key };
  const claim = { ...interval(2, 120, 150, 10, 40), counterGeneration: key };
  const missingEnd = { ...a, to: null };
  const missingStart = { ...a, from: null };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 105, ended: 160 });
  const period = { start: 110, end: 150 };
  for (const copies of [[a, missingEnd], [missingEnd, a], [missingStart, a]]) {
    const result = measureUsage([...copies.map(row => timed([row])), timed([claim])], period)[2];
    assert.equal(result.observed, null);
    assert.ok(result.reasons.includes('overlap'));
  }
  const uncertain = measureUsage([timed([a]), timed([{ ...missingEnd, from: 111 }]), timed([claim])], period)[2];
  assert.ok(uncertain.reasons.includes('overlap'));
});

test('a known endpoint inside its own trial remains evidence if its other endpoint is outside', () => {
  const key = id(901);
  const scoped = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const extension = { ...interval(2, 140, 160, 25, 30), counterGeneration: key };
  const timed = (row, scope, started, ended) => ({ ...run([row], { mode: 'cumulative', scope }), started, ended });
  const period = { start: 110, end: 140 };
  const evaluate = row => measureUsage([
    timed(scoped, 'exclusive', 100, 150), timed(row, 'inclusive', 140, 150),
  ], period)[0];
  const conflict = evaluate(extension);
  assert.equal(conflict.total, null);
  assert.deepEqual(conflict.originIds, []);
  const consistent = { ...extension, before: c(20, 0) };
  assert.equal(evaluate(consistent).total.total, 20);
  assert.equal(evaluate({ ...extension, counterGeneration: id(902) }).total.total, 20);
});


test('authoritative evidence from another record can disprove local generation coverage before inference', () => {
  const key = id(901);
  const range = { ...interval(1, 120, 145, 25, 45), counterGeneration: key };
  const conflicting = { id: id(2), from: 130, before: c(60, 0), counterGeneration: key };
  const unknown = { id: id(3), from: 135, before: c(80, 0) };
  const target = { ...interval(4, 160, 175, 60, 75), counterGeneration: key };
  const independent = { ...interval(5, 178, 185, 0, 7), counterGeneration: id(902) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 190 });
  const period = { start: 115, end: 190 };
  const evaluate = (point, testimony) => measureUsage([
    timed([range, point], 'inclusive'), timed(testimony, 'inclusive'), timed([target, independent], 'exclusive'),
  ], period)[2];
  const rejected = evaluate(unknown, [conflicting]);
  assert.equal(rejected.observed.total, 22);
  assert.deepEqual(rejected.originIds, [target.id, independent.id]);
  assert.equal(evaluate({ ...unknown, counterGeneration: key }, [conflicting]).observed.total, 7);
  assert.equal(evaluate(unknown, []).observed.total, 22);
});


test('a verified endpoint key can protect the same original coordinates supplied by another record', () => {
  const firstKey = id(901), secondKey = id(902);
  const whole = { ...interval(1, 115, 145, 0, 30), counterGeneration: firstKey };
  const witness = { ...whole, counterGeneration: secondKey };
  const claim = { ...interval(2, 135, 156, 20, 42), counterGeneration: secondKey };
  const timed = (rows, scope, started, ended) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  const period = { start: 110, end: 160 };
  const evaluate = (row, started, ended) => measureUsage([
    timed([whole], 'exclusive', 105, 160),
    timed([row], 'inclusive', started, ended),
    timed([claim], 'exclusive', 110, 165),
  ], period)[2];
  for (const window of [[125, 155], [110, 140], [105, 150]]) {
    const overlap = evaluate(witness, ...window);
    assert.equal(overlap.observed, null);
    assert.ok(overlap.reasons.includes('overlap'));
  }
  assert.equal(evaluate(witness, 120, 140).observed.total, 22);
});


test('combined placement cannot extend an exclusive claim past its own trial window', () => {
  const key = id(901);
  const whole = { ...interval(1, 110, 140, 0, 30), counterGeneration: key };
  const left = { ...whole, to: null };
  const right = { ...whole, from: null };
  const isolated = { ...interval(2, 121, 129, 10, 20), counterGeneration: key };
  const timed = (rows, scope, started, ended) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  const period = { start: 110, end: 145 };
  const exclusiveLeft = timed([left], 'exclusive', 100, 120);
  const exclusiveRight = timed([right], 'exclusive', 130, 150);
  const include = timed([whole], 'inclusive', 100, 150);
  const child = timed([isolated], 'exclusive', 120, 130);
  for (const evidence of [[exclusiveLeft, exclusiveRight], [exclusiveRight, exclusiveLeft], [include, exclusiveLeft]]) {
    const result = measureUsage([...evidence, child], period).at(-1);
    assert.equal(result.observed.total, 10);
    assert.deepEqual(result.originIds, [isolated.id]);
  }
  for (const evidence of [
    [include, timed([left], 'exclusive', 100, 135)],
    [timed([whole], 'exclusive', 100, 150), exclusiveLeft],
  ]) {
    const result = measureUsage([...evidence, child], period).at(-1);
    assert.equal(result.observed, null);
    assert.ok(result.reasons.includes('overlap'));
  }
});


test('a shared original point inside two separate claims keeps their overlap unassignable', () => {
  const a = interval(1, 110, 135, 0, 25);
  const b = interval(2, 125, 150, 15, 40);
  const independent = interval(3, 155, 165, 50, 60);
  const point = { id: id(4), from: 130, before: c(20, 0) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 105, ended: 170 });
  const period = { start: 110, end: 165 };
  const evaluate = right => measureUsage([timed([a, point]), timed([b, independent, right])], period);
  const overlap = evaluate(point);
  assert.equal(overlap[0].observed, null);
  assert.equal(overlap[1].observed.total, 10);
  assert.deepEqual(overlap[1].originIds, [independent.id]);
  for (const separate of evaluate({ ...point, id: id(5) })) assert.ok(separate.reasons.includes('overlap'));
  // Even when neither copy measured a counter, the same ID and clock
  // still place the original inside both claims.
  const location = { id: point.id, from: 130 };
  for (const rightId of [location.id, id(5)]) {
    const [left, right] = measureUsage([timed([a, location]), timed([b, independent, { ...location, id: rightId }])], period);
    assert.deepEqual(left.originIds, []);
    assert.deepEqual(right.originIds, [independent.id]);
  }
});


test('exact endpoint evidence can disprove a range before an interior point borrows its generation', () => {
  const key = id(901);
  const disputed = { ...interval(1, 120, 145, 25, 45), counterGeneration: key };
  const bound = { id: id(2), from: 145, before: c(60, 0) };
  const interior = { id: id(3), from: 135, before: c(80, 0) };
  const target = { ...interval(4, 160, 175, 60, 75), counterGeneration: key };
  const independent = { ...interval(5, 178, 185, 0, 7), counterGeneration: id(902) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 190 });
  const period = { start: 115, end: 190 };
  const evaluate = (end, point) => measureUsage([
    timed([disputed, point], 'inclusive'), timed([disputed, end], 'inclusive'),
    timed([target, independent], 'exclusive'),
  ], period)[2];
  for (const witness of [bound, { ...bound, counterGeneration: key }]) {
    const result = evaluate(witness, interior);
    assert.equal(result.observed.total, 22);
    assert.deepEqual(result.originIds, [target.id, independent.id]);
  }
  assert.equal(evaluate({ ...bound, before: c(45, 0) }, interior).observed.total, 22);
  assert.equal(evaluate(bound, { ...interior, counterGeneration: key }).observed.total, 7);
});


test('an established local boundary carries subcounter constraints into its adjacent interval', () => {
  const first = { ...interval(1, 110, 120, 10, 12), before: c(10, 0, 8), after: c(12, 0, null) };
  const second = { ...interval(2, 120, 140, 12, 16), before: c(12, 0, null), after: c(16, 0, 5) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 140 });
  const period = { start: 110, end: 140 };
  const conflict = measureUsage([timed([first, second])], period)[0];
  assert.equal(conflict.total, null);
  assert.deepEqual(conflict.originIds, []);
  const coherent = { ...second, after: c(16, 0, 9) };
  assert.equal(measureUsage([timed([first, coherent])], period)[0].total.total, 6);
  const reset = measureUsage([timed([
    { ...first, counterGeneration: id(901) }, { ...second, counterGeneration: id(902) },
  ])], period)[0];
  assert.equal(reset.total.total, 6);
});

test('an exclusive interval extending outside its trial can still overlap inside the window', () => {
  const key = id(901);
  const extension = { ...interval(1, 100, 140, 0, 40), counterGeneration: key };
  const isolated = { ...interval(2, 120, 135, 25, 35), counterGeneration: key };
  const timed = (rows, started, ended) => ({ ...run(rows, { mode: 'cumulative' }), started, ended });
  const period = { start: 110, end: 140 };
  const evaluate = row => measureUsage([timed([row], 110, 150), timed([isolated], 115, 145)], period);
  const overlap = evaluate(extension);
  assert.ok(overlap[0].reasons.includes('outside_run'));
  assert.equal(overlap[1].observed, null);
  assert.ok(overlap[1].reasons.includes('overlap'));
  assert.equal(evaluate({ ...extension, counterGeneration: id(902) })[1].observed.total, 10);
  assert.ok(evaluate({ ...extension, to: 155 })[1].reasons.includes('overlap'));
});


test('an inadmissible reset marker cannot hide an established boundary contradiction', () => {
  const left = { ...interval(1, 110, 130, 10, 12), before: c(10, 0, 8), after: c(12, 0, null) };
  const right = { ...interval(2, 130, 150, 12, 16), before: c(12, 0, null), after: c(16, 0, 5) };
  const outside = { ...interval(3, 90, 130, 0, 12, false), after: c(12, 0, null) };
  const malformed = { ...outside, id: 'invalid' };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 165 });
  const period = { start: 130, end: 150 };
  for (const rows of [[left, right], [outside, left, right], [malformed, left, right]]) {
    const result = measureUsage([timed(rows)], period)[0];
    assert.equal(result.total, null);
    assert.deepEqual(result.originIds, []);
  }
  const ambiguous = { ...interval(4, 100, 130, 0, 12, false), after: c(12, 0, 2) };
  const partitioned = measureUsage([timed([ambiguous, left, right])], period)[0];
  assert.equal(partitioned.observed.total, 4);
  assert.deepEqual(partitioned.originIds, [right.id]);
});


test('a verified reset separates a local unlabelled endpoint before generation inference', () => {
  const key = id(901), old = { ...interval(1, 110, 130, 0, 20), counterGeneration: key };
  const reset = interval(2, 128, 130, 12, 0, false), next = interval(3, 130, 150, 0, 10);
  const tail = { ...interval(4, 166, 172, 0, 6), counterGeneration: id(902) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 175 });
  const view = (marker, later = next, other = []) => measureUsage([timed([old, ...marker, later]), timed([tail, ...other])],
    { start: 130, end: 175 }).map(row => row.originIds);
  assert.deepEqual(view([reset]), [[next.id], [tail.id]]);
  assert.deepEqual(view([reset], { ...next, counterGeneration: key }), [[next.id], [tail.id]]);
  for (const marker of [[], [{ ...reset, from: 100 }], [{ ...reset, id: 'invalid' }]]) {
    assert.deepEqual(view(marker), [[], [tail.id]]);
  }
  assert.deepEqual(view([], next, [reset]), [[], [tail.id]]);
});

test('only independently attributed endpoints can dispute either side of a confirmed reset', () => {
  const g = id(901), h = id(902);
  const tail = { ...interval(4, 156, 165, 0, 9), counterGeneration: h };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 170 });
  for (const after of [true, false]) {
    const at = after ? 140 : 110;
    const old = { ...interval(1, 110, 140, after ? 100 : 5, after ? 130 : 30), counterGeneration: g };
    const reset = after ? interval(2, 130, 140, 130, 20, false) : interval(2, 110, 120, 20, 5, false);
    const current = { ...(after ? interval(3, 140, 147, 20, 26) : interval(3, 103, 110, 14, 20)), counterGeneration: g };
    const point = { id: id(5), to: at, after: c(20, 0), counterGeneration: g };
    const side = { id: old.id, [after ? 'to' : 'from']: at, [after ? 'after' : 'before']: c(after ? 130 : 5, 0),
      sameGeneration: true, counterGeneration: g };
    for (const [witnesses, expected] of [[[], 15], [[side], 9], [[{ ...side, counterGeneration: h }], 15],
      [[{ ...side, [after ? 'after' : 'before']: {} }], 15], [[{ ...side, [after ? 'to' : 'from']: at + 1,
        [after ? 'after' : 'before']: { output: 0 } }], after ? 9 : 15]]) {
      const records = [old, reset, current, point, tail];
      for (const order of [records, records.toReversed()]) {
        const prepared = prepareUsage([timed(order, 'exclusive'), timed(witnesses, 'inclusive')]);
        const daily = prepared.measure({ start: 100, end: 170 })[0];
        assert.deepEqual(prepared.measure(null, [170, 170])[0], daily);
        assert.equal(daily.observed.total, expected);
        assert.deepEqual(daily.originIds.toSorted(), expected === 15 ? [current.id, tail.id] : [tail.id]);
      }
    }
  }
});

test('a gap does not let a disputed reset or an interior point establish continuity', () => {
  const g = id(901);
  const prior = { id: id(1), from: 115, before: c(18, 0, 8), counterGeneration: g };
  const reset = { ...interval(2, 120, 130, 20, 20, false), before: c(20, 0, null), after: c(20, 0, null) };
  const later = { ...interval(3, 131, 145, 21, 31), before: c(21, 0, 5), after: c(31, 0, 8) };
  const inside = { id: id(4), from: 135, before: c(25, 0, 7), counterGeneration: g };
  const tail = { ...interval(5, 150, 156, 0, 6), counterGeneration: id(902) };
  const timed = (rows, scope, started = 105, ended = 160) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  const exclusive = timed([prior, reset, later, inside, tail], 'exclusive');
  const view = (witness, expected) => {
    for (const records of [[exclusive, witness], [witness, exclusive]]) {
      const prepared = prepareUsage(records), index = records.indexOf(exclusive);
      const daily = prepared.measure({ start: 131, end: 160 })[index];
      assert.deepEqual(prepared.measure(null, records.map(() => 160))[index].originIds, daily.originIds);
      assert.deepEqual(daily.originIds, expected);
    }
  };
  for (const [clock, counts, other, at] of [['from', 'before', 'to', 120], ['to', 'after', 'from', 130]]) {
    const side = { id: reset.id, [clock]: at, [counts]: c(20, 0, null), sameGeneration: true };
    for (const copy of [side, { ...side, [counts]: null }]) view(timed([copy], 'inclusive'), [later.id, tail.id]);
    for (const unqualified of [timed([{ ...side, id: id(6) }], 'inclusive'),
      timed([{ ...side, [clock]: at + 1 }], 'inclusive'), timed([{ ...side, [other]: 'invalid' }], 'inclusive'),
      timed([{ ...side, sameGeneration: undefined }], 'inclusive'), timed([{ ...side, counterGeneration: 'bad' }], 'inclusive'),
      timed([side], 'inclusive', at + 1), { ...timed([side], 'inclusive'), usage: { ...timed([side], 'inclusive').usage, source: 'invalid' } }]) {
      view(unqualified, [later.id, tail.id]);
    }
  }
});

test('an exact local endpoint connects a single known generation across a missing label', () => {
  const key = id(901);
  const left = { ...interval(1, 110, 130, 10, 12), before: c(10, 0, 8), after: c(12, 0, null) };
  const right = { ...interval(2, 130, 150, 12, 16), before: c(12, 0, null), after: c(16, 0, 5) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 150 });
  const period = { start: 110, end: 150 };
  for (const rows of [[{ ...left, counterGeneration: key }, right], [left, { ...right, counterGeneration: key }]]) {
    assert.equal(measureUsage([timed(rows)], period)[0].total, null);
    const feasible = { ...rows[1], after: c(16, 0, 9) };
    assert.equal(measureUsage([timed([rows[0], feasible])], period)[0].total.total, 6);
  }
});

test('a completed placement preserves an unkeyed claim within the partial owner window', () => {
  const outer = interval(1, 110, 140, 0, 30);
  const inside = interval(2, 120, 130, 10, 20);
  const stopped = { ...outer, to: null };
  const timed = (rows, scope, started, ended) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  const period = { start: 105, end: 150 };
  const parent = timed([outer, inside], 'inclusive', 105, 150);
  const scoped = timed([inside], 'exclusive', 115, 140);
  const evaluate = ended => measureUsage([parent, timed([stopped], 'exclusive', 105, ended), scoped], period)[2];
  assert.equal(evaluate(135).observed, null);
  assert.equal(evaluate(120).observed.total, 10);
});


test('local adjacent mixed-label intervals keep bound constraints across the whole verified chain', () => {
  const key = id(901);
  const first = { ...interval(1, 110, 130, 10, 12), before: c(10, 0, 8), after: c(12, 0, null) };
  const middle = { ...interval(2, 130, 150, 12, 16), before: c(12, 0, null), after: c(16, 0, null) };
  const last = { ...interval(3, 150, 170, 16, 20), before: c(16, 0, null), after: c(20, 0, 5) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 170 });
  const period = { start: 110, end: 170 };
  const variants = [
    [first, { ...middle, counterGeneration: key }, last],
    [first, { ...middle, counterGeneration: key }, { ...last, counterGeneration: key }],
    [{ ...first, counterGeneration: key }, { ...middle, counterGeneration: key }, last],
  ];
  for (const rows of variants) {
    const result = measureUsage([timed(rows)], period)[0];
    assert.equal(result.observed.total, 4);
    assert.deepEqual(result.originIds, [middle.id]);
    const coherent = [...rows.slice(0, 2), { ...rows[2], after: c(20, 0, 9) }];
    assert.equal(measureUsage([timed(coherent)], period)[0].total.total, 10);
  }
  const separate = measureUsage([timed([
    { ...first, counterGeneration: id(902) }, middle, { ...last, counterGeneration: key },
  ])], period)[0];
  assert.equal(separate.total.total, 10);
});


test('a verified point inside a claim supplies its possible overlap generation', () => {
  const key = id(901);
  const wide = interval(1, 110, 140, 0, 30);
  const narrow = { ...interval(2, 120, 135, 10, 25), counterGeneration: key };
  const point = { id: id(3), from: 125, before: c(15, 0), counterGeneration: key };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 105, ended: 150 });
  const period = { start: 110, end: 140 };
  const evaluate = (witness, scoped = narrow) => measureUsage([timed([wide, witness]), timed([scoped])], period);
  assert.ok(evaluate(point).every(result => result.observed === null && result.reasons.includes('overlap')));
  for (const alternate of [{ ...point, from: 110, before: c(0, 0) }, { ...point, counterGeneration: id(902) }]) {
    assert.ok(evaluate(alternate).every(r => r.observed === null && r.reasons.includes('overlap')));
  }
});


test('a generation established at the local boundary supplies overlap evidence for the connected claim', () => {
  const key = id(901);
  const unkeyed = interval(1, 110, 140, 0, 30);
  const keyed = { ...interval(2, 140, 160, 30, 50), counterGeneration: key };
  const other = { ...interval(3, 120, 135, 10, 25), counterGeneration: key };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 105, ended: 165 });
  const period = { start: 110, end: 160 };
  const evaluate = candidate => measureUsage([timed([unkeyed, keyed]), timed([candidate])], period);
  const overlapping = evaluate(other);
  assert.equal(overlapping[0].observed.total, 20);
  assert.deepEqual(overlapping[0].originIds, [keyed.id]);
  assert.equal(overlapping[1].observed, null);
  assert.ok(overlapping[1].reasons.includes('overlap'));
  assert.deepEqual(evaluate({ ...other, counterGeneration: id(902) }).map(r => r.originIds), [[keyed.id], []]);
});


test('a generation evidenced by another copy protects the exclusive placement from double counting', () => {
  const key = id(901);
  const claim = interval(1, 110, 140, 0, 30);
  const linked = { ...interval(2, 140, 160, 30, 50), counterGeneration: key };
  const other = { ...interval(3, 125, 135, 15, 25), counterGeneration: key };
  const unrelated = interval(4, 165, 175, 50, 55);
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 105, ended: 180 });
  const period = { start: 110, end: 175 };
  const evaluate = (copy, competitor) => measureUsage([
    timed([copy, linked], 'inclusive'), timed([claim], 'exclusive'), timed([competitor, unrelated], 'exclusive'),
  ], period);
  const overlap = evaluate(claim, other);
  assert.equal(overlap[1].observed, null);
  assert.equal(overlap[2].observed.total, 5);
  assert.deepEqual(overlap[2].originIds, [unrelated.id]);
  assert.deepEqual(evaluate({ ...claim, id: id(5) }, other)[2].originIds, [unrelated.id]);
  assert.deepEqual(evaluate(claim, { ...other, counterGeneration: id(902) })[2].originIds, [unrelated.id]);
});


test('a verified point checks the unlabelled local interval containing it', () => {
  const intervalUnderTest = interval(1, 110, 140, 0, 20);
  const point = { id: id(2), from: 125, before: c(25, 0), counterGeneration: id(901) };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 145 });
  const period = { start: 110, end: 140 };
  assert.equal(measureUsage([timed([intervalUnderTest, point])], period)[0].total, null);
  const coherent = { ...point, before: c(15, 0) };
  assert.equal(measureUsage([timed([intervalUnderTest, coherent])], period)[0].total.total, 20);
});

test('a misplaced copy cannot borrow the original generation for numeric evidence', () => {
  const key = id(901);
  const original = { ...interval(1, 110, 130, 0, 20), counterGeneration: key };
  const wrong = interval(1, 115, 170, 100, 105);
  const observed = { ...interval(2, 140, 150, 25, 35), counterGeneration: key };
  const timed = (rows, scope, ended) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended });
  const period = { start: 110, end: 150 };
  const evaluate = evidence => measureUsage([
    timed([original], 'inclusive', 150), timed(evidence, 'inclusive', 150), timed([observed], 'exclusive', 160),
  ], period)[2];
  assert.equal(evaluate([wrong]).observed.total, 10);
  const verified = { id: id(3), from: 115, before: c(100, 0), counterGeneration: key };
  assert.equal(evaluate([wrong, verified]).observed, null);
});

test('a disputed coordinate cannot attest a remote generation across a gap', () => {
  const key = id(901), second = id(902);
  const source = { ...interval(1, 110, 130, 100, 105), counterGeneration: key };
  const later = { ...interval(2, 140, 151, 20, 31), counterGeneration: key };
  const independent = { ...interval(3, 160, 168, 0, 8), counterGeneration: id(903) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 105, ended: 170 });
  for (const side of ['from', 'to']) {
    const disputed = { id: source.id, before: c(100, 0), after: c(105, 0), counterGeneration: second };
    const evaluate = (at, first) => {
      const copy = { ...disputed, [side]: at };
      const inputs = (first ? [copy, source, source] : [source, source, copy]).map(row => timed([row], 'inclusive'));
      return measureUsage([...inputs, timed([later, independent], 'exclusive')], null)[3].originIds;
    };
    for (const first of [true, false]) {
      assert.deepEqual(evaluate(116, first), [later.id, independent.id]);
      assert.deepEqual(evaluate(source[side], first), [later.id, independent.id]);
    }
  }
});

test('a partial copy cannot use another row to narrow the uncertain side within its trial', () => {
  const first = interval(1, 110, 120, 0, 10);
  const second = interval(2, 120, 130, 10, 20);
  const partial = { ...first, to: null };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 130 });
  const period = { start: 110, end: 130 };
  for (const copies of [[first, partial], [partial, first]]) {
    const result = measureUsage([timed([...copies, second])], period)[0];
    assert.equal(result.total, null);
    assert.equal(result.observed, null);
    assert.ok(result.reasons.includes('overlap'));
  }
  const divergent = { ...partial, from: 111 };
  assert.equal(measureUsage([timed([first, divergent, second])], period)[0].observed, null);
});


test('a verified local point constrains the contiguous unlabelled interval boundary', () => {
  const first = { ...interval(1, 116, 136, 1, 26), before: c(1, 0, 0), after: c(26, 0, null) };
  const next = { ...interval(2, 136, 156, 26, 46), before: c(26, 0, null), after: c(46, 0, 5) };
  const point = { id: id(3), from: 128, before: c(15, 0, 10), counterGeneration: id(901) };
  const independent = { ...interval(4, 160, 167, 0, 7), counterGeneration: id(902) };
  const timed = (rows, scope = 'exclusive') => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 170 });
  const period = { start: 116, end: 167 };
  const evaluate = (later, local) => measureUsage([timed([first, later, local, independent])], period)[0];
  const conflict = evaluate(next, point);
  assert.equal(conflict.observed.total, 7);
  assert.deepEqual(conflict.originIds, [independent.id]);
  const control = { ...next, after: c(46, 0, 12) };
  assert.equal(evaluate(control, point).observed.total, 52);
  const elsewhere = measureUsage([timed([first, next, independent]), timed([point], 'inclusive')], period)[0];
  assert.equal(elsewhere.observed.total, 52);
});

test('a coordinate-incompatible copy cannot assign its key back to the original', () => {
  const key = id(901);
  const original = interval(1, 110, 130, 100, 105);
  const outOfWindow = { ...interval(1, 115, 170, 10, 20), counterGeneration: key };
  const target = { ...interval(2, 140, 150, 25, 35), counterGeneration: key };
  const independent = { ...interval(3, 155, 161, 0, 6), counterGeneration: id(902) };
  const timed = (rows, scope, ended) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended });
  const period = { start: 110, end: 165 };
  const first = timed([original], 'inclusive', 150), wrong = timed([outOfWindow], 'inclusive', 145);
  const uncertain = timed([target, independent], 'exclusive', 170);
  for (const records of [[first, wrong], [wrong, first]]) {
    const result = measureUsage([...records, uncertain], period).at(-1);
    assert.equal(result.observed.total, 16);
    assert.deepEqual(result.originIds, [target.id, independent.id]);
  }
  const matching = timed([{ ...original, counterGeneration: key }], 'inclusive', 145);
  assert.equal(measureUsage([first, matching, uncertain], period).at(-1).observed.total, 6);
});


test('an out-of-window point copy cannot revoke an original interval placement in either order', () => {
  const key = id(901);
  const original = { ...interval(1, 110, 140, 0, 30), counterGeneration: key };
  const point = { id: original.id, from: 160, before: c(50, 0), counterGeneration: key };
  const competing = { ...interval(2, 120, 135, 10, 25), counterGeneration: key };
  const independent = interval(3, 145, 155, 30, 37);
  const timed = (rows, scope, ended) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended });
  const stale = timed([point], 'inclusive', 145);
  const declared = timed([original], 'exclusive', 155);
  const observed = timed([competing, independent], 'exclusive', 165);
  const period = { start: 105, end: 155 };
  for (const records of [[stale, declared], [declared, stale]]) {
    const report = measureUsage([...records, observed], period).at(-1);
    assert.equal(report.observed.total, 7);
    assert.deepEqual(report.originIds, [independent.id]);
    assert.ok(report.reasons.includes('overlap'));
  }
});


test('interior generation witnesses distinguish adjacent epochs and reject a mixed interval', () => {
  const left = { ...interval(1, 116, 136, 1, 26), before: c(1, 0, 0), after: c(26, 0, null) };
  const right = { ...interval(2, 136, 156, 26, 46), before: c(26, 0, null), after: c(46, 0, 5) };
  const point = (n, at, value, cached, generation) =>
    ({ id: id(n), from: at, before: c(value, 0, cached), counterGeneration: id(generation) });
  const a = point(3, 128, 15, 10, 901), b = point(4, 148, 35, 4, 902);
  const independent = { ...interval(5, 160, 167, 0, 7), counterGeneration: id(903) };
  const timed = (rows, scope = 'exclusive') => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 170 });
  const period = { start: 116, end: 168 };
  const evaluate = (rows, other = []) => measureUsage([timed(rows), timed(other, 'inclusive')], period)[0];
  for (const rows of [[left, a, right, b], [b, right, a, left]]) {
    const separate = evaluate([...rows, independent]);
    assert.equal(separate.observed.total, 52);
    assert.deepEqual(separate.originIds.sort(), [left.id, right.id, independent.id]);
    const same = evaluate([...rows.filter(row => row !== b), { ...b, counterGeneration: a.counterGeneration }, independent]);
    assert.equal(same.observed.total, 7);
    assert.deepEqual(same.originIds, [independent.id]);
  }
  const range = interval(6, 116, 156, 1, 43);
  const tail = { ...interval(7, 160, 166, 0, 6), counterGeneration: independent.counterGeneration };
  const first = point(3, 128, 15, 0, 901), next = point(4, 148, 35, 0, 902);
  const mixed = evaluate([range, first, next, tail]);
  assert.equal(mixed.observed.total, 6);
  assert.deepEqual(mixed.originIds, [tail.id]);
  for (const control of [
    evaluate([range, first, { ...next, counterGeneration: first.counterGeneration }, tail]),
    evaluate([range, first, tail], [next]),
    evaluate([range, first, { ...next, from: 157 }, tail]),
  ]) assert.equal(control.observed.total, 48);
});

test('conflicting copies retain their shared endpoint and withhold both dependent increments', () => {
  const left = interval(1, 100, 120, 0, 20), right = interval(2, 120, 140, 25, 45);
  const tail = { ...interval(3, 145, 151, 0, 6), counterGeneration: id(903) };
  const point = (value, key) => ({ id: id(4), from: 120, before: c(value, 0), counterGeneration: key });
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 155 });
  const evaluate = (first, later, initial, last) =>
    prepareUsage([timed([first, initial]), timed([later, last, tail])]);
  const original = evaluate(left, right, point(20), point(25));
  const period = { start: 100, end: 152 };
  for (const rows of [original.measure(period), original.measure(null, [152, 152]), original.measure(period)]) {
    assert.equal(rows[0].observed, null);
    assert.deepEqual(rows[0].originIds, []);
    assert.equal(rows[1].observed.total, 6);
    assert.deepEqual(rows[1].originIds, [tail.id]);
  }
  const aligned = evaluate(left, interval(2, 120, 140, 20, 40), point(20), point(20)).measure(period);
  assert.deepEqual(aligned.map(row => row.observed.total), [20, 26]);
  const reset = evaluate({ ...left, counterGeneration: id(901) }, { ...right, counterGeneration: id(902) },
    point(20, id(901)), { ...point(25, id(902)), id: id(5) }).measure(period);
  assert.deepEqual(reset.map(row => row.observed.total), [20, 26]);
  const unlabelled = evaluate({ ...left, counterGeneration: id(901) }, { ...right, counterGeneration: id(902) },
    point(20), point(25)).measure(period);
  assert.deepEqual(unlabelled.map(row => row.observed.total), [20, 26]);
});

test('a shared point can compare touching edges without certifying other ranges', () => {
  const key = id(901), other = id(902);
  const left = interval(1, 110, 120, 0, 20), right = interval(2, 120, 140, 25, 45);
  const tail = { ...interval(3, 170, 176, 0, 6), counterGeneration: other };
  const point = { id: id(4), from: 120, before: { output: 0 } };
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 180 });
  const report = (first, next, copy, extra = tail) => {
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
  const received = (witness, extra) => prepareUsage([timed([witness, ...extra]), timed([point, right, tail])])
    .measure({ start: 105, end: 178 })[1].originIds;
  for (const from of [119, 120, 121]) assert.deepEqual(received(point, [{ ...isolated, from }]), [right.id, tail.id]);
  assert.deepEqual(received(point, [isolated, { ...isolated, id: id(39), before: c(60, 0) }]), [right.id, tail.id]);
  assert.deepEqual(received(point, [interval(40, 110, 130, 50, 60)]), [tail.id]);
  assert.deepEqual(received({ ...point, before: c(50, 0) }, []), [tail.id]);
});

test('prepared projections retain a snapshot and isolate period-specific overlap decisions', () => {
  const key = id(901), wide = { ...interval(1, 20, 60, 0, 40), counterGeneration: key };
  const narrow = { ...interval(2, 40, 50, 20, 30), counterGeneration: key };
  const safe = { ...interval(3, 65, 75, 0, 8), counterGeneration: id(902) };
  const input = [run([wide, safe], { mode: 'cumulative' }), run([narrow], { mode: 'cumulative' })];
  const prepared = prepareUsage(input);
  const day = { start: 60, end: 75 };
  const expected = measureUsage(input, day);
  input[0].usage.rows.length = 0;
  input[0].ended = 1;
  const lifetime = prepared.measure(null);
  assert.equal(lifetime[0].observed.total, 8);
  assert.ok(lifetime[0].reasons.includes('overlap'));
  assert.deepEqual(prepared.measure(day), expected);
  assert.deepEqual(prepared.measure(null, [20, 40]).map(row => row.originIds), [[], []]);
  assert.deepEqual(prepared.measure(null), lifetime);
});


test('a key established inside a trial checks its interval without exporting its endpoints', () => {
  const key = id(901), left = interval(1, 10, 40, 100, 145);
  const proof = { id: id(2), from: 25, before: c(120, 0), counterGeneration: key };
  const later = { ...interval(3, 50, 60, 130, 140), counterGeneration: key };
  const evaluate = row => measureUsage([run([row, proof], { mode: 'cumulative' }), run([later], { mode: 'cumulative' })], null);
  assert.deepEqual(evaluate(left).map(row => row.observed.total), [45, 10]);
  assert.deepEqual(evaluate({ ...left, counterGeneration: key }).map(row => row.observed), [null, null]);
});


test('a sparse certified reading does not export locally inferred subcounts at the same coordinate', () => {
  for (const dimension of ['input', 'output']) {
    const reading = (total, inner) => dimension === 'input' ? c(total, 0, inner, 0) : c(0, total, 0, inner);
    const key = id(901);
    const unlabelled = { ...interval(1, 110, 140, 0, 0), before: reading(100, 0), after: reading(140, 30) };
    const witness = { id: id(2), from: 125, before: reading(125, null), counterGeneration: key };
    const end = { id: id(3), from: 140, before: reading(140, null), counterGeneration: key };
    const reset = { id: id(4), from: 140, before: reading(0, null), counterGeneration: id(902) };
    const later = { ...interval(5, 150, 160, 0, 0), before: reading(150, 10), after: reading(160, 12), counterGeneration: key };
    const tail = { ...interval(6, 162, 168, 5, 11), counterGeneration: id(903) };
    const timed = (rows, started, ended) => ({ ...run(rows, { mode: 'cumulative' }), started, ended });
    for (const copy of [false, true]) {
      for (const extra of [[], [witness], [witness, reset]]) {
        for (const inner of [null, 30]) {
          const boundary = { ...end, before: reading(140, inner) };
          const data = [timed([unlabelled, boundary, ...extra], 110, 140),
            timed(copy ? [boundary, later] : [later], 140, 160), timed([tail], 162, 168)];
          const prepared = prepareUsage(data);
          for (const view of [prepared.measure({ start: 105, end: 180 }), prepared.measure(null, [180, 180, 180])]) {
            assert.deepEqual(view.map(row => row.observed?.total ?? null), [40, inner === null ? 10 : null, 6]);
            assert.deepEqual(view.map(row => row.originIds), [[unlabelled.id], inner === null ? [later.id] : [], [tail.id]]);
          }
        }
      }
    }
  }
});

test('a matching exclusive copy retains its confirmed footprint only within its own window', () => {
  const outer = interval(1, 110, 140, 100, 130), inner = interval(2, 125, 135, 115, 125);
  const tail = { ...interval(3, 162, 168, 5, 11), counterGeneration: id(902) };
  const timed = (rows, started, ended, scope = 'exclusive') =>
    ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  const evaluate = (copy, start, end, scope) => {
    const prepared = prepareUsage([timed([outer, inner], 105, 150, 'inclusive'), timed([copy], start, end, scope),
      timed([inner], 125, 135), timed([tail], 162, 168)]);
    return [prepared.measure({ start: 105, end: 180 }), prepared.measure(null, [180, 180, 180, 180])];
  };
  for (const [start, end] of [[110, 140], [120, 140], [120, 150], [126, 130]]) {
    for (const report of evaluate(outer, start, end)) {
      assert.deepEqual(report.map(row => row.observed?.total ?? null), [null, null, null, 6]);
      assert.ok(report[2].reasons.includes('overlap'));
      assert.deepEqual(report[3].originIds, [tail.id]);
    }
  }
  for (const copy of [{ ...outer, to: 141 }, { ...outer, id: id(4) }]) {
    for (const report of evaluate(copy, 120, 150)) assert.ok(report[2].reasons.includes('overlap'));
  }
  for (const views of [evaluate(outer, 135, 140), evaluate({ ...outer, counterGeneration: 'invalid' }, 120, 150),
    evaluate(outer, 120, 150, 'inclusive')]) {
    for (const report of views) {
      assert.deepEqual(report[2].originIds, [inner.id]);
      assert.equal(report[2].observed.total, 10);
    }
  }
});

test('partially timed copies rely on their own trial and never on a sibling to complete a range', () => {
  const key = id(901), whole = { ...interval(1, 110, 145, 0, 35), counterGeneration: key };
  const competitor = { ...interval(2, 124, 135, 14, 25), counterGeneration: key };
  const tail = { ...interval(3, 162, 168, 0, 6), counterGeneration: id(902) };
  const timed = (rows, scope, started, ended) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  const evaluate = (copy, window, original = whole) => {
    const prepared = prepareUsage([timed([original], 'inclusive', 100, 170), timed([copy], 'exclusive', ...window),
      timed([competitor, tail], 'exclusive', 105, 175)]);
    const daily = prepared.measure({ start: 105, end: 175 });
    assert.deepEqual(prepared.measure(null, [175, 175, 175])[2].originIds, daily[2].originIds);
    return daily[2].originIds;
  };
  for (const sameGeneration of [undefined, true]) {
    for (const [missing, at, window, touching] of [
      ['to', 'from', [120, 180], [135, 180]], ['from', 'to', [100, 140], [100, 124]],
    ]) {
      const copy = { ...whole, [missing]: null, sameGeneration };
      const open = missing === 'to';
      for (const result of [evaluate(copy, window), evaluate({ ...copy, [at]: copy[at] + 1 }, window),
        evaluate({ ...copy, [missing]: 'invalid' }, window)]) {
        assert.deepEqual(result, open ? [] : [tail.id]);
      }
      assert.deepEqual(evaluate(copy, touching), open ? [competitor.id] : [competitor.id, tail.id]);
      assert.deepEqual(evaluate({ ...copy, counterGeneration: 'invalid' }, window), [competitor.id, tail.id]);
      for (const result of [evaluate({ ...copy, id: id(4) }, window), evaluate(copy, window, { ...whole, id: id(4) })]) {
        assert.deepEqual(result, open && !sameGeneration ? [] : [tail.id]);
      }
    }
  }
});

test('incompatible partial copies cannot supply the missing side of an exclusive claim', () => {
  const key = id(901), other = id(902);
  const full = { ...interval(1, 120, 135, 20, 35), counterGeneration: key };
  const tail = { ...interval(3, 182, 188, 0, 6), counterGeneration: id(903) };
  const timed = (rows, scope, started, ended) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  for (const [firstSide, secondSide, start] of [['to', 'from', 145], ['from', 'to', 109]]) {
    const contender = { ...interval(2, start, start + 10, start - 100, start - 90), counterGeneration: key };
    for (const a of [undefined, true]) for (const b of [undefined, true]) {
      const claim = { ...full, [firstSide]: null, sameGeneration: a };
      const opposite = { ...full, [secondSide]: null, sameGeneration: b, counterGeneration: other };
      const view = (copy, complete = [], window = [100, 170]) => measureUsage([
        timed([claim], 'exclusive', 107, 170), timed([copy, ...complete], 'inclusive', ...window),
        timed([contender, tail], 'exclusive', 100, 190),
      ], null)[2].originIds;
      assert.deepEqual(view(opposite), [tail.id]);
      assert.deepEqual(view({ ...opposite, id: id(4) }), [tail.id]);
      assert.deepEqual(view(opposite, [], [140, 160]), [tail.id]);
      assert.deepEqual(view({ ...opposite, counterGeneration: key }), [tail.id]);
      assert.deepEqual(view(opposite, [full]), [tail.id]);
    }
  }
});

test('an interior witness cannot establish a generation across a gap between unkeyed intervals', () => {
  const key = id(901), left = interval(1, 10, 20, 0, 20), right = interval(2, 30, 40, 15, 25);
  const point = (n, from, input, counterGeneration = key) => ({ id: id(n), from, before: c(input, 0), counterGeneration });
  const a = point(3, 15, 10), b = point(4, 35, 20);
  const tail = interval(5, 51, 57, 0, 6), reset = interval(6, 23, 26, 22, 5, false);
  const local = rows => run(rows, { mode: 'cumulative' });
  const view = (...owners) => measureUsage([...owners.map(local), local([tail])], { start: 30, end: 60 })
    .slice(-2).map(row => row.originIds);
  const accepted = [[right.id], [tail.id]], refuted = [[], [tail.id]];
  for (const extra of [[], [reset], [{ ...reset, id: 'invalid' }]]) {
    assert.deepEqual(view([left, a, right, b, ...extra]), accepted);
  }
  assert.deepEqual(view([left, a], [right, b]), accepted);
  assert.deepEqual(view([left, a, right, { ...b, counterGeneration: id(902) }]), accepted);
  const tagged = row => ({ ...row, counterGeneration: key });
  assert.deepEqual(view([tagged(left), a, tagged(right), b]), refuted);
  assert.deepEqual(view([tagged(left), a], [tagged(right), b]), refuted);
  const coherent = tagged(interval(2, 30, 40, 21, 31));
  assert.deepEqual(view([tagged(left), a, coherent, point(4, 35, 25)]), accepted);
  const sparse = { ...left, after: c(20, 0, null) };
  const after = { ...coherent, counterGeneration: null, before: c(21, 0, 5), after: c(31, 0, 10) };
  assert.deepEqual(view([sparse, { ...a, before: c(10, 0, 8) }, after, { ...b, before: c(25, 0, null) }]), accepted);
});

test('isolated certified points check explicitly keyed intervals without lending their key to a gap', () => {
  const key = id(901), other = id(902);
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 100, ended: 175 });
  const tail = { ...interval(8, 160, 166, 0, 6), counterGeneration: id(903) };
  for (const field of ['input', 'output', 'cachedInput', 'reasoning']) {
    const counts = (at, value) => {
      if (field === 'input') return c(value, 0);
      if (field === 'output') return c(0, value);
      return field === 'cachedInput' ? c(5 * at, 0, value) : c(0, 5 * at, 0, value);
    };
    const first = { ...interval(1, 110, 120, 0, 10), before: counts(110, 0), after: counts(120, 10) };
    const later = { ...interval(2, 130, 140, 20, 30), before: counts(130, 20), after: counts(140, 30) };
    const point = (n, from, value, counterGeneration = key) => ({ id: id(n), from, before: counts(from, value), counterGeneration });
    const a = point(3, 115, 5), b = point(4, 135, 25);
    const gap = point(5, 125, 25);
    const firstOnly = [[first.id], [tail.id]], both = [[first.id, later.id], [tail.id]];
    const view = (rows, elsewhere = []) => {
      const prepared = prepareUsage([timed(rows), timed([tail, ...elsewhere])]);
      const daily = prepared.measure({ start: 105, end: 170 }).map(r => r.originIds);
      assert.deepEqual(prepared.measure(null, [170, 170]).map(r => r.originIds), daily);
      return daily;
    };
    const keyed = { ...later, counterGeneration: key };
    assert.deepEqual(view([first, a, gap, later, b]), both);
    assert.deepEqual(view([first, a, gap, keyed, b]), firstOnly);
    assert.deepEqual(view([first, a, point(5, 125, 15), keyed, b]), both);
    assert.deepEqual(view([first, a, point(5, 125, 25, other), keyed, b]), both);
    assert.deepEqual(view([first, a, later, b], [gap]), both);
    assert.deepEqual(view([first, a, keyed, b], [gap]), firstOnly);
    assert.deepEqual(view([keyed, b, point(5, 129, 24)]), [[], [tail.id]]);
    assert.deepEqual(view([keyed, b, point(5, 141, 26)]), [[], [tail.id]]);
    assert.deepEqual(view([keyed, b, point(5, 141, 31)]), [[later.id], [tail.id]]);
    const reset = interval(6, 126, 129, 30, 10, false);
    assert.deepEqual(view([first, a, gap, reset, later, b]), both);
    assert.deepEqual(view([first, a, gap, { ...reset, id: 'invalid' }, keyed, b]), firstOnly);
  }
});

test('the two ends of a shared reset corroborate only intervals on their respective sides', () => {
  const reset = interval(1, 120, 130, 40, 25, false);
  const first = { ...interval(2, 105, 120, 20, 40), counterGeneration: id(901) };
  const later = { ...interval(3, 130, 150, 25, 45), counterGeneration: id(902) };
  const tail = { ...interval(4, 160, 166, 0, 6), counterGeneration: id(903) };
  const timed = (rows, scope, started = 100) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended: 175 });
  const view = (shared, before, after, { parent = shared, extra = [], start = 100 } = {}) =>
    measureUsage([timed([parent, ...extra], 'inclusive', start), timed([shared, before, after, tail], 'exclusive')],
      { start: 100, end: 170 })[1].originIds;
  const all = [first.id, later.id, tail.id];
  const wrongBefore = { ...first, after: c(35, 0) }, wrongAfter = { ...later, before: c(20, 0) };
  assert.deepEqual(view(reset, first, later), all);
  assert.deepEqual(view(reset, wrongBefore, later), [later.id, tail.id]);
  assert.deepEqual(view(reset, first, wrongAfter), [first.id, tail.id]);
  assert.deepEqual(view(reset, wrongBefore, wrongAfter), [tail.id]);
  for (const options of [{ parent: { ...reset, id: id(5) } }, { parent: { ...reset, id: 'invalid' } }, { start: 125 }]) {
    assert.deepEqual(view(reset, wrongBefore, wrongAfter, options), [tail.id]);
    const missing = { ...reset, before: c(null, 0), after: c(null, 0) };
    assert.deepEqual(view(missing, wrongBefore, wrongAfter, { ...options, parent: options.parent ?? reset }), all);
  }
  const otherSide = { ...interval(6, 125, 130, 100, 110), counterGeneration: id(905) };
  assert.deepEqual(view(reset, first, later, { extra: [otherSide] }), all);
  const cached = { ...reset, before: c(40, 0, 10), after: c(25, 0, 10) };
  const left = { ...first, before: c(20, 0, 15), after: c(40, 0, null) };
  const right = { ...later, before: c(25, 0, null), after: c(45, 0, 8) };
  assert.deepEqual(view(cached, left, right), [tail.id]);
});

test('matching reset coordinates retain independent evidence for each side when copies differ', () => {
  const reset = interval(1, 120, 130, 40, 25, false);
  const tail = { ...interval(4, 160, 166, 0, 6), counterGeneration: id(903) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 100, ended: 175 });
  for (const tagged of [true, false]) {
    const first = { ...interval(2, 105, 120, 20, 40), counterGeneration: tagged ? id(901) : undefined };
    const later = { ...interval(3, 130, 150, 25, 45), counterGeneration: tagged ? id(902) : undefined };
    const all = [first.id, later.id, tail.id];
    const view = (parent, child, left = first, right = later, extra = []) => {
      const prepared = prepareUsage([timed([parent, ...extra], 'inclusive'), timed([child, left, right, tail], 'exclusive')]);
      const day = prepared.measure({ start: 100, end: 170 })[1].originIds;
      assert.deepEqual(prepared.measure(null, [170, 170])[1].originIds, day);
      return day;
    };
    for (const side of ['before', 'after']) {
      const before = side === 'before';
      const expected = [before ? later.id : first.id, tail.id];
      const sparse = { ...reset, [side]: c(null, 0) };
      const differing = { ...reset, [side]: c(before ? 35 : 20, 0) };
      const left = before ? { ...first, after: c(35, 0) } : first;
      const right = before ? later : { ...later, before: c(20, 0) };
      for (const [parent, child] of [[sparse, reset], [reset, sparse]]) {
        assert.deepEqual(view(parent, child, left, right), expected);
        assert.deepEqual(view(parent, child), all);
      }
      const malformedOther = { ...reset, [before ? 'after' : 'before']: { output: 'invalid' } };
      assert.deepEqual(view(malformedOther, sparse, left, right), expected);
      for (const [parent, child] of [[reset, differing], [differing, reset]]) {
        assert.deepEqual(view(parent, child), expected);
      }
      const at = before ? 120 : 130;
      const otherSide = before ? interval(5, at, at + 5, 81, 95) : interval(5, at - 5, at, 81, 95);
      const sameSide = before ? interval(5, at - 5, at, 81, 95) : interval(5, at, at + 5, 81, 95);
      const point = { id: id(6), from: at, before: c(95, 0) };
      assert.deepEqual(view(reset, reset, first, later, [otherSide]), all);
      assert.deepEqual(view(reset, reset, first, later, [point]), all);
      assert.deepEqual(view(reset, reset, first, later, [sameSide]), expected);
      const invalidEdge = { ...sameSide, [before ? 'after' : 'before']: c(48, 0, 51) };
      assert.deepEqual(view(reset, reset, first, later, [invalidEdge]), all);
      assert.deepEqual(view(reset, reset, first, later, [{ ...sameSide, from: sameSide.from + 1, to: sameSide.to + 1 }]), all);
      assert.deepEqual(view({ ...sparse, id: id(7) }, sparse, left, right), all);
      const misplaced = { ...reset, from: 119, to: 131 };
      assert.deepEqual(view(misplaced, sparse, left, right), all);
    }
  }
});

test('a partial copy preserves uncertainty even when a parent reports both coordinates', () => {
  const first = { ...interval(1, 110, 130, 0, 20), counterGeneration: id(901) };
  const later = { ...interval(2, 130, 150, 20, 40), counterGeneration: id(901) };
  const timed = (rows, scope) => ({ ...run(rows, { mode: 'cumulative', scope }), started: 110, ended: 150 });
  for (const [given, adjacent, missing, known] of [[first, later, 'to', 'from'], [later, first, 'from', 'to']]) {
    const partial = { ...given, [missing]: null, sameGeneration: undefined };
    const view = (parents, copy = partial) => measureUsage([timed(parents, 'inclusive'), timed([copy, adjacent], 'exclusive')],
      { start: adjacent.from, end: adjacent.to })[1];
    const confirmed = view([given]);
    assert.equal(confirmed.observed, null);
    assert.ok(confirmed.reasons.includes('overlap'));
    assert.ok(confirmed.reasons.includes('invalid_row'));
    assert.equal(confirmed.total, null);
    for (const result of [view([]), view([{ ...given, id: id(3) }]), view([{ ...given, [known]: given[known] + 1 }]),
      view([given, { ...given, [missing]: given[missing] - 1 }]), view([given], { ...partial, [missing]: 'invalid' })]) {
      assert.equal(result.observed, null);
      assert.ok(result.reasons.includes('overlap'));
    }
  }
});

test('only eligible reset copies determine coordinates and each side qualifies its own readings', () => {
  const reset = { ...interval(1, 120, 130, 48, 25, false), before: c(48, 0, 8), after: c(25, 0, 4) };
  const first = { ...interval(2, 110, 120, 22, 48), before: c(22, 0, 4), after: c(48, 0, 8), counterGeneration: id(901) };
  const next = { ...interval(3, 130, 150, 25, 49), before: c(25, 0, 4), after: c(49, 0, 8), counterGeneration: id(902) };
  const tail = { ...interval(4, 160, 166, 0, 6), counterGeneration: id(903) };
  const timed = (rows, scope, started = 100, source = 'codex-counter') =>
    ({ ...run(rows, { mode: 'cumulative', scope, source }), started, ended: 175 });
  const all = [first.id, next.id, tail.id];
  const view = (parent, child, extra = [], reverse = false) => {
    const records = [...(parent ? [timed([parent], 'inclusive')] : []), ...extra];
    if (reverse) records.reverse();
    const prepared = prepareUsage([...records, timed([child, first, next, tail], 'exclusive')]);
    const report = prepared.measure({ start: 105, end: 170 }).at(-1);
    assert.deepEqual(prepared.measure(null, Array(records.length + 1).fill(170)).at(-1).originIds, report.originIds);
    return report.originIds;
  };
  for (const side of ['before', 'after']) {
    const before = side === 'before', value = before ? 48 : 25, inner = before ? 8 : 4;
    const expected = [before ? next.id : first.id, tail.id];
    const other = before ? 'after' : 'before', otherExpected = [before ? first.id : next.id, tail.id];
    const sparse = { ...reset, [side]: c(null, 0, null) };
    const invalid = { ...reset, [side]: c(value, 0, value + 3) };
    const conflicting = { ...reset, [side]: c(value, 0, inner + 1) };
    const both = { ...invalid, [other]: c(before ? 26 : 49, 0, before ? 4 : 8) };
    assert.deepEqual(view(invalid, reset), all);
    assert.deepEqual(view(reset, invalid), all);
    assert.deepEqual(view(both, reset), otherExpected);
    assert.deepEqual(view(null, both), otherExpected);
    assert.deepEqual(view(null, conflicting), expected);
    assert.deepEqual(view(null, sparse), all);
    assert.deepEqual(view(null, reset), all);
    const wrong = { ...reset, from: 118, to: 134 };
    for (const record of [timed([wrong], 'inclusive', 140), timed([{ ...wrong, counterGeneration: 'invalid' }], 'inclusive'),
      timed([wrong], 'inclusive', 100, 'unapproved'), timed([{ ...wrong, id: id(7) }], 'inclusive')]) {
      for (const reverse of [false, true]) assert.deepEqual(view(conflicting, sparse, [record], reverse), expected);
    }
    assert.deepEqual(view(conflicting, sparse, [timed([wrong], 'inclusive')]), expected);
  }
});

test('partial point witnesses cannot certify independence for overlapping unkeyed origins', () => {
  const key = id(901), original = interval(1, 110, 140, 0, 30);
  const claimant = { ...interval(2, 120, 135, 10, 25), counterGeneration: key };
  const tail = { ...interval(3, 160, 166, 0, 6), counterGeneration: id(903) };
  const timed = (rows, scope, started = 105, ended = 170) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  const view = (copy, parentOriginal = original, extra = []) =>
    measureUsage([timed([parentOriginal, copy], 'inclusive'), timed([original], 'exclusive'),
      timed([claimant, tail], 'exclusive'), ...extra], { start: 105, end: 170 }).slice(1, 3).map(row => row.originIds);
  const withheld = [[], [tail.id]];
  for (const known of ['from', 'to']) for (const sameGeneration of [true, undefined]) {
    const partial = { id: id(4), [known]: 125, before: c(15, 0), after: c(15, 0), sameGeneration, counterGeneration: key };
    assert.deepEqual(view(partial), withheld);
    assert.deepEqual(view(partial, { ...original, id: id(8) }), withheld);
    assert.deepEqual(view({ ...partial, [known]: 141, before: c(30, 0), after: c(30, 0) }), withheld);
    assert.deepEqual(view({ ...partial, counterGeneration: id(902) }), withheld);
    assert.deepEqual(view({ ...partial, counterGeneration: 'invalid' }), withheld);
    const forged = { ...partial, [known]: 114, before: c(4, 0), after: c(4, 0) };
    const collision = timed([forged], 'inclusive');
    assert.deepEqual(view(partial, original, [collision]), withheld);
    assert.deepEqual(view(partial, original, [timed([forged], 'inclusive', 145, 170)]), withheld);
    const elsewhere = timed([partial], 'inclusive');
    assert.deepEqual(view({ ...partial, id: id(6), counterGeneration: undefined }, original, [elsewhere]), withheld);
  }
});

test('a reimport can claim a verified original interval without attesting continuity or its readings', () => {
  const g = id(901), h = id(902);
  const whole = { ...interval(1, 110, 145, 0, 35), counterGeneration: g };
  const copy = { ...whole, sameGeneration: undefined };
  const inside = { ...interval(2, 124, 135, 14, 25), counterGeneration: g };
  const tail = { ...interval(3, 160, 166, 0, 6), counterGeneration: id(903) };
  const timed = (rows, scope, started, ended) => ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  const view = ({ claimant = copy, source = whole, competitor = inside, window = [100, 175], reverse = false }) => {
    const parent = timed([source], 'inclusive', 100, 175), child = timed([claimant], 'exclusive', ...window);
    const owners = reverse ? [child, parent] : [parent, child];
    const prepared = prepareUsage([...owners, timed([competitor, tail], 'exclusive', 100, 175)]);
    const daily = prepared.measure({ start: 100, end: 175 });
    assert.deepEqual(prepared.measure(null, [175, 175, 175]), daily);
    return { claimant: daily[reverse ? 0 : 1], observed: daily[2] };
  };
  for (const reverse of [true, false]) {
    for (const claimant of [copy, { ...copy, counterGeneration: null }, { ...copy, to: null }, { ...copy, from: null },
      { ...copy, before: null, after: null }, { ...copy, before: c(200, 0), after: c(500, 0) }]) {
      const result = view({ claimant, reverse });
      assert.deepEqual(result.claimant.originIds, []);
      assert.equal(result.claimant.total, null);
      const withheldTail = claimant.to === null;
      assert.deepEqual(result.observed.originIds, withheldTail ? [] : [tail.id]);
      assert.equal(result.observed.observed?.total ?? null, withheldTail ? null : 6);
      assert.ok(result.observed.reasons.includes('overlap'));
    }
    for (const window of [[115, 175], [100, 135], [125, 134]]) {
      assert.deepEqual(view({ window, reverse }).observed.originIds, [tail.id]);
    }
    for (const window of [[100, 110], [145, 175], [100, 124], [135, 175]]) {
      assert.deepEqual(view({ window, reverse }).observed.originIds, [inside.id, tail.id]);
    }
  }
  for (const claimant of [{ ...copy, id: 'invalid' }, { ...copy, counterGeneration: 'invalid' }]) {
    assert.deepEqual(view({ claimant }).observed.originIds, [inside.id, tail.id]);
  }
  for (const claimant of [{ ...copy, id: id(4) }, { ...copy, from: 111 }, { ...copy, to: 144 },
    { ...copy, sameGeneration: false }]) assert.deepEqual(view({ claimant }).observed.originIds, [tail.id]);
  assert.deepEqual(view({ source: copy }).observed.originIds, [tail.id]);
  assert.deepEqual(view({ source: { ...whole, counterGeneration: null } }).observed.originIds, [tail.id]);
  assert.deepEqual(view({ claimant: whole }).observed.originIds, [tail.id]);
  for (const key of [g, h]) {
    const result = view({ claimant: { ...copy, counterGeneration: h }, competitor: { ...inside, counterGeneration: key } });
    assert.deepEqual(result.observed.originIds, [tail.id]);
    assert.ok(result.claimant.reasons.includes('conflicting_id'));
  }
  const separate = { ...interval(5, 148, 155, 40, 47), counterGeneration: g };
  assert.deepEqual(view({ competitor: separate, claimant: { ...copy, before: c(200, 0), after: c(500, 0) } })
    .observed.originIds, [separate.id, tail.id]);
  const high = { ...whole, before: c(100, 0), after: c(135, 0) };
  const disputed = { ...copy, counterGeneration: h };
  assert.deepEqual(view({ source: high, claimant: disputed, competitor: separate }).observed.originIds, [separate.id, tail.id]);
  assert.deepEqual(view({ source: high, claimant: { ...disputed, from: 111 }, competitor: separate }).observed.originIds,
    [separate.id, tail.id]);
});

const cumulative = (rows, scope = 'exclusive', source = 'codex-counter') => ({
  ...run(rows, { mode: 'cumulative', source, scope, complete: false }), started: 100, ended: 180,
});

function checkHeldOverlap(a, b, extra, safe) {
  for (const reverse of [false, true]) {
    const trial = rows => cumulative(reverse ? rows.concat(rows).toReversed() : rows);
    const records = [trial(a), trial(b), ...extra, trial([safe])];
    if (reverse) records.reverse();
    const p = prepareUsage(records);
    for (const [period, cuts] of [[{ start: 100, end: 180 }], [null, records.map(() => 180)]]) {
      const { rows, positiveRunIndices } = p.measureWithEvidence(period, cuts);
      const ordered = reverse ? rows.toReversed() : rows;
      assert.deepEqual(ordered.flatMap(row => row.originIds), [safe.id]);
      assert.deepEqual(positiveRunIndices, new Set([reverse ? 0 : rows.length - 1]));
      for (const held of ordered.slice(0, 2)) {
        assert.equal(held.observed, null);
        assert.equal(held.total, null);
        assert.ok(held.reasons.includes('overlap'));
      }
      assert.equal(ordered.at(-1).observed.total, 9);
    }
  }
}

test('a third copy disputing the position of a shared point cannot release overlapping claims', () => {
  const a = interval(1, 110, 137, 0, 27), b = interval(2, 124, 151, 14, 41);
  const point = { id: id(3), from: 130, before: c(20, 0) };
  const safe = interval(4, 155, 164, 0, 9);
  for (const extra of [[], [point], [{ ...point, from: 131 }], [{ ...point, from: 131, before: null }]]) {
    checkHeldOverlap([a, point], [b, point], [cumulative(extra, 'inclusive')], safe);
  }
});

test('a disputed initial reading cannot release overlapping claims at the other end of a chain', () => {
  const a = { ...interval(1, 110, 120, 0, 10), counterGeneration: id(901) };
  const b = interval(2, 120, 140, 10, 30);
  const competing = { ...interval(3, 125, 135, 15, 25), counterGeneration: id(901) };
  const safe = interval(4, 155, 164, 0, 9);
  for (const disputed of [{ ...a, before: c(2, 0) }, { ...a, after: c(15, 0) }]) {
    checkHeldOverlap([a, disputed, b], [competing], [], safe);
    checkHeldOverlap([a, b], [competing], [cumulative([disputed], 'inclusive')], safe);
  }
});

test('each approved source accepts both modes and a repeated complete observation exactly once', () => {
  for (const source of ['codex-counter', 'codex-turn', 'approved-record']) {
    const counts = c(100, 20, 80, 5);
    const delta = { ...interval(1, 0, 100, 0, 100), after: counts };
    for (const [mode, observation] of [['events', { id: id(1), at: 10, counts }], ['cumulative', delta]]) {
      const report = copies => prepareUsage([run(copies, { source, mode })]).measureWithEvidence(null);
      const once = report([observation]);
      assert.deepEqual(report([observation, { ...observation }]), once);
      assert.deepEqual(once.rows[0].total, { ...counts, total: 120 });
      assert.deepEqual(once.rows[0].originIds, [observation.id]);
      assert.deepEqual(once.positiveRunIndices, new Set([0]));
    }
  }
});

test('only distinct directly verified keys establish independence for overlapping claims across trials', () => {
  const first = interval(1, 110, 135, 0, 25);
  const second = interval(2, 120, 140, 10, 30);
  const tail = interval(3, 145, 154, 30, 39);
  const key = id(901), other = id(902);
  for (const a of [undefined, key, other]) for (const b of [undefined, key, other]) {
    const x = { ...first, counterGeneration: a }, y = { ...second, counterGeneration: b };
    const independent = a && b && a !== b;
    for (const reverse of [false, true]) {
      const records = [cumulative([x, x]), cumulative([y, tail])];
      if (reverse) records.reverse();
      const p = prepareUsage(records);
      const result = p.measureWithEvidence({ start: 100, end: 180 });
      assert.deepEqual(p.measureWithEvidence(null, [180, 180]), result);
      const rows = reverse ? result.rows.toReversed() : result.rows;
      assert.deepEqual(rows.map(row => row.originIds), independent ? [[x.id], [y.id, tail.id]] : [[], [tail.id]]);
      assert.equal(rows[1].observed.total, independent ? 29 : 9);
      assert.equal(rows[0].reasons.includes('overlap'), !independent);
      assert.deepEqual(result.positiveRunIndices, new Set(independent ? [0, 1] : [reverse ? 0 : 1]));
    }
    const same = measureUsage([cumulative([x, y, tail])], null)[0];
    assert.deepEqual(same.originIds, [tail.id]);
    assert.ok(same.reasons.includes('overlap'));
  }
});

test('generation independence depends on trial declarations and positions, separately from amounts', () => {
  const a = id(901), b = id(902);
  const outer = { ...interval(1, 100, 150, 0, 50), counterGeneration: a };
  const other = { ...interval(2, 115, 130, 15, 30), counterGeneration: b };
  const safe = { ...interval(3, 155, 162, 55, 62), counterGeneration: id(903) };
  const inner = { ...interval(4, 135, 145, 35, 45), counterGeneration: b };
  const point = { id: id(5), from: 125, before: c(25, 0), counterGeneration: b };
  const observed = (rows, scope) => ({ ...cumulative(rows, scope), ended: 150 });
  function check(subjects, target, expected) {
    const records = [...subjects, cumulative([target]), cumulative([safe])];
    for (const reverse of [false, true]) {
      const order = reverse ? records.toReversed().map(record => {
        const { usage } = record;
        return { ...record, usage: { ...usage, rows: usage.rows.concat(usage.rows).toReversed() } };
      }) : records;
      const prepared = prepareUsage(order);
      const daily = prepared.measureWithEvidence({ start: 100, end: 180 });
      assert.deepEqual(prepared.measureWithEvidence(null, order.map(() => 180)), daily);
      const rows = reverse ? daily.rows.toReversed() : daily.rows;
      assert.equal(rows.reduce((sum, row) => sum + (row.observed?.total ?? 0), 0), expected);
      assert.deepEqual(rows.at(-1).originIds, [safe.id]);
      assert.deepEqual(rows.at(-2).originIds, expected === 7 ? [] : [other.id]);
      assert.equal(rows.at(-2).reasons.includes('overlap'), expected === 7);
      assert.equal(daily.positiveRunIndices.has(reverse ? 1 : order.length - 2), expected !== 7);
    }
  }
  check([observed([outer])], other, 72);
  check([observed([outer])], { ...other, counterGeneration: a }, 7);
  for (const alternative of [{ ...outer, after: c(60, 0) }, { ...outer, before: null },
    { ...outer, before: c(20, 0), after: c(10, 0) }, { ...outer, after: c(60, 0, 61) }]) {
    check([observed([outer, alternative])], other, 22);
    check([observed([outer]), observed([alternative], 'inclusive')], other, 22);
  }
  for (const witness of [point, { ...point, sameGeneration: false }, { ...point, from: 135, sameGeneration: true },
    inner, { ...inner, sameGeneration: false }, { ...inner, sameGeneration: false, to: null },
    { ...inner, sameGeneration: false, to: 160 }, { ...inner, before: null, after: null },
    { ...inner, after: c(20, 0) }, { ...inner, after: c(45, 0, 46) }, { ...inner, to: null }]) {
    check([observed([outer, witness])], other, 7);
    check([observed([outer, { ...outer, after: c(65, 0) }, witness])], other, 7);
    check([observed([outer]), observed([outer, witness], 'inclusive')], other, 7);
    check([observed([{ ...outer, before: null }, witness])], other, 7);
  }
  for (const neutral of [{ ...point, from: 150, before: c(50, 0) }, { ...point, before: null }, { ...point, counterGeneration: a },
    { ...point, from: 151 }, { ...point, counterGeneration: 'invalid' }]) {
    check([observed([outer, neutral])], other, 72);
  }
  check([observed([outer, { ...outer, from: 101 }])], other, 7);
  check([observed([outer, { ...outer, counterGeneration: id(904) }])], other, 7);
  check([observed([{ ...outer, from: null, to: null }])], other, 7);
});

test('invalid pairs of clocks only withhold local intervals they might intersect', () => {
  const key = id(901), row = { ...interval(1, 110, 120, 50, 60), counterGeneration: key };
  const safe = { ...interval(2, 160, 167, 65, 72), counterGeneration: key };
  const period = { start: 105, end: 175 };
  for (const [from, to, affected] of [[110, 110, false], [120, 120, false], [150, 150, false],
    [115, 115, true], [119, 113, true], [130, 105, true], [150, 148, false], [103, 100, false], [180, 175, false]]) {
    const invalid = { ...interval(3, from, to, 100, 0), counterGeneration: key };
    for (const input of [[invalid, row, safe], [row, invalid, safe], [row, safe, invalid, invalid]]) {
      const prepared = prepareUsage([cumulative(input)]);
      const day = prepared.measureWithEvidence(period);
      assert.deepEqual(prepared.measureWithEvidence(null, [175]), day);
      const [view] = day.rows;
      assert.equal(view.total, null);
      assert.ok(view.reasons.includes('invalid_row'));
      assert.equal(view.observed.total, affected ? 7 : 17);
      assert.deepEqual(view.originIds, affected ? [safe.id] : [row.id, safe.id]);
      assert.deepEqual(day.positiveRunIndices, new Set([0]));
      const independent = measureUsage([cumulative([invalid]), cumulative([row, safe])], period)[1];
      assert.equal(independent.observed.total, 17);
    }
  }
});

test('local continuity checks known counters across missing totals in either direction', () => {
  const key = id(901), other = id(902);
  const timed = rows => ({ ...run(rows, { mode: 'cumulative' }), started: 110, ended: 170 });
  const independent = { ...interval(5, 160, 170, 1, 8), counterGeneration: id(903) };
  for (const input of [true, false]) {
    const reading = (total, inner, opposite = 0) => input ? c(total, opposite, inner) : c(opposite, total, 0, inner);
    const row = (n, from, to, before, after) =>
      ({ id: id(n), from, to, before, after, sameGeneration: true });
    for (const reverse of [false, true]) for (const [initial, ending] of [[8, 5], [1, 10]]) {
      // Either the subcount itself or its complement must decrease.
      const first = row(1, 110, 120, reading(10, initial, reverse ? 0 : null), reading(12, null));
      const last = row(2, 120, 140, reading(12, null), reading(16, ending, reverse ? null : 0));
      const period = reverse ? { start: 110, end: 120 } : { start: 120, end: 140 };
      const amount = reverse ? 2 : 4;
      const target = reverse ? first : last;
      const check = (records, expected) => {
        for (const rows of [records, records.concat(records).toReversed()]) {
          const prepared = prepareUsage([timed([...rows, independent])]);
          const day = prepared.measureWithEvidence(period);
          const [view] = day.rows;
          assert.equal(view.total?.total ?? null, expected);
          assert.equal(view.reasons.includes('discontinuity'), expected === null);
          assert.deepEqual(view.originIds, expected === null ? [] : [target.id]);
          assert.deepEqual(day.positiveRunIndices, new Set(expected === null ? [] : [0]));
          const lifetime = prepared.measureWithEvidence(null, [period.end]);
          assert.equal(lifetime.rows[0].originIds.includes(target.id), expected !== null);
          assert.equal(lifetime.positiveRunIndices.has(0), expected !== null);
          const whole = prepared.measure(null)[0];
          assert.ok(whole.originIds.includes(independent.id));
          assert.equal(whole.observed.total, (expected ?? 0) + 7);
        }
      };
      for (const [left, right] of [[undefined, undefined], [key, undefined], [undefined, key], [key, key]]) {
        check([{ ...first, counterGeneration: left }, { ...last, counterGeneration: right }], null);
      }
      if (initial > ending) {
        // The directly measured subcount also remains a constraint when
        // its own primary count, or both primary counts, are absent.
        for (const opposite of [0, null]) {
          const start = reverse ? first : { ...first, before: reading(null, initial, opposite) };
          const end = reverse ? { ...last, after: reading(null, ending, opposite) } : last;
          check([start, end], null);
        }
      }
      check([{ ...first, counterGeneration: key }, { ...last, counterGeneration: other }], amount);
      check([first, { ...last, after: reading(16, initial + 1, reverse ? null : 0) }], amount);
    }
  }
});

test('a partially measured middle interval constrains both sides unless separated by a gap or reset', () => {
  const key = id(901);
  for (const input of [true, false]) {
    const reading = (total, inner, opposite = 0) => input ? c(total, opposite, inner) : c(opposite, total, 0, inner);
    const first = { ...interval(1, 110, 120, 0, 0), before: reading(10, 8), after: reading(12, null) };
    const middle = { ...interval(2, 120, 130, 0, 0), before: reading(12, null, null), after: reading(13, null, null) };
    const last = { ...interval(3, 130, 140, 0, 0), before: reading(13, null), after: reading(16, 5) };
    const check = (rows, rejected) => {
      const trial = { ...cumulative(rows), started: 110, ended: 140 };
      const prepared = prepareUsage([trial]);
      const expected = rejected ? [] : [first.id, last.id];
      assert.deepEqual(prepared.measure(null, [140])[0].originIds, expected);
      for (const edge of [first, last]) {
        const view = prepared.measure({ start: edge.from, end: edge.to })[0];
        assert.deepEqual(view.originIds, rejected ? [] : [edge.id]);
        assert.equal(view.reasons.includes('discontinuity'), rejected);
      }
    };
    check([first, middle, last], true);
    check([first, { ...middle, counterGeneration: key }, last], true);
    check([first, middle, { ...last, after: reading(16, 9) }], false);
    check([first, { ...middle, sameGeneration: false }, last], false);
    check([first, last], false);
    check([{ ...first, counterGeneration: key }, middle, { ...last, counterGeneration: id(902) }], false);
  }
});

test('a rejected copy in another trial cannot change local continuity by input order', () => {
  const first = { ...interval(1, 110, 120, 10, 12), before: c(10, null, 8), after: c(12, 0, null) };
  const last = { ...interval(2, 120, 140, 12, 16), before: c(12, 0, null), after: c(16, 0, 5) };
  const point = { id: id(3), from: 115, before: c(30, 0, 8) };
  const parent = cumulative([first, point], 'inclusive');
  const child = cumulative([first, last]);
  for (const records of [[parent, child], [child, parent]]) {
    const prepared = prepareUsage(records);
    for (const view of [prepared.measure({ start: 120, end: 140 }), prepared.measure(null, [140, 140])]) {
      assert.equal(view[records.indexOf(child)].observed, null);
      assert.ok(view[records.indexOf(child)].reasons.includes('discontinuity'));
    }
  }
});

test('matching copies provide one claim with only the generation attested by their own trial', () => {
  const a = { ...interval(1, 100, 150, 0, 50), counterGeneration: id(901) };
  const b = { ...interval(2, 115, 130, 15, 30), counterGeneration: id(902) };
  const tail = { ...interval(3, 155, 162, 55, 62), counterGeneration: id(903) };
  const copy = interval(1, 100, 150, 0, 50);
  const control = [[a.id], [b.id], [tail.id]], disputed = [[], [b.id], [tail.id]], overlap = [[], [], [tail.id]];
  const check = (first, expected, supplement = [], second = [b]) => {
    for (const reverse of [false, true]) {
      const trial = rows => cumulative(reverse ? rows.concat(rows).toReversed() : rows);
      const runs = [trial(first), trial(second), trial([tail]), ...supplement];
      if (reverse) runs.reverse();
      const prepared = prepareUsage(runs);
      const day = prepared.measureWithEvidence({ start: 100, end: 180 });
      assert.deepEqual(prepared.measureWithEvidence(null, runs.map(() => 180)), day);
      const observed = (reverse ? day.rows.toReversed() : day.rows).slice(0, 3);
      assert.deepEqual(observed.map(r => r.originIds), expected);
      assert.deepEqual(observed.map(r => r.observed?.total ?? null),
        [expected[0].length ? 50 : null, expected[1].length ? 15 : null, 7]);
      assert.equal(observed[1].reasons.includes('overlap'), !expected[1].length);
      for (const [i, ids] of expected.entries()) {
        assert.equal(day.positiveRunIndices.has(reverse ? runs.length - 1 - i : i), !!ids.length);
      }
    }
  };
  check([a], control);
  check([a, copy], control);
  check([copy, a, { ...copy, counterGeneration: null }], control, [], [b, { ...b, counterGeneration: undefined }]);
  check([a, { ...copy, after: c(60, 0) }], disputed);
  check([a, { ...copy, before: c(null, 0) }], disputed);
  check([a, copy, { ...copy, after: c(60, 0) }], disputed);
  const partial = { id: a.id, to: 150, sameGeneration: true };
  const labelled = { ...partial, counterGeneration: a.counterGeneration };
  check([labelled, partial], disputed);
  check([labelled, partial, { ...labelled, counterGeneration: id(904) }], overlap);
  check([labelled, partial], overlap, [cumulative([{ ...labelled, counterGeneration: id(904) }], 'inclusive')]);
  check([copy], overlap);
  check([copy], overlap, [cumulative([a], 'inclusive')]);
  check([a, copy], overlap, [], [{ ...b, counterGeneration: a.counterGeneration }]);
  check([a, copy, { id: id(4), from: 140, before: c(40, 0), counterGeneration: b.counterGeneration }], overlap);
  for (const incompatible of [{ from: 110 }, { to: 140 }, { sameGeneration: false },
    { counterGeneration: id(904) }, { counterGeneration: b.counterGeneration }]) {
    check([a, copy, { ...copy, ...incompatible }], overlap);
    check([a, copy], overlap, [cumulative([{ ...copy, ...incompatible }], 'inclusive')]);
  }
});
