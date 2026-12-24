import type { UsageRun, Period, Cutoffs } from '../scripts/lib/usage-measurement.mjs';
import type { Row, Options } from './helpers/usage-measurement-fixture.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureUsage, prepareUsage } from '../scripts/lib/usage-measurement.mjs';
import { id, c, event, interval, run, cumulative } from './helpers/usage-measurement-fixture.mts';

test('positive run evidence uses the same eligible observations and reporting boundaries as allocation', () => {
  const inspect = (records: UsageRun[], period: Period | null, cutoffs: Cutoffs | undefined, expected: number[]) => {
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
  const scoped = (rows: Row[]) => run(rows, { mode: 'cumulative' });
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
    [Number.MAX_SAFE_INTEGER, 0, [0]], [Number.MAX_SAFE_INTEGER, 1, []]] satisfies [number | null, number | null, number[]][]) {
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
  assert.equal(e.total?.total, 2); assert.equal(e.events, 1); assert.deepEqual(outside.reasons, []); assert.equal(outside.total?.total, 0);
  const [valid, boundary, gap, overlap] = [
    run([interval(3, 10, 15, 0, 2), interval(4, 15, 20, 2, 5)], { mode: 'cumulative' }),
    run([interval(5, 5, 20, 0, 5)], { mode: 'cumulative' }),
    run([interval(6, 10, 15, 0, 2)], { mode: 'cumulative' }),
    run([interval(7, 10, 17, 0, 2), interval(8, 16, 20, 2, 5)], { mode: 'cumulative' })
  ].map(record => measureUsage([record], { start: 10, end: 20 })[0]);
  assert.equal(valid.total?.total, 5); assert.ok(boundary.reasons.includes('boundary')); assert.equal(boundary.observed, null);
  assert.ok(gap.reasons.includes('gap')); assert.ok(overlap.reasons.includes('overlap')); assert.equal(overlap.observed, null);
});

test('zero-duration trials require evidence at their instant', () => {
  const instant = (rows: Row[], options: Options = {}) => ({ ...run(rows, options), started: 10, ended: 10 });
  const [observed, empty, unavailable, cumulative] = measureUsage([
    instant([event(1, 10, 10, 2)]), instant([]), { started: 10, ended: 10 }, instant([], { mode: 'cumulative' })
  ], { start: 10, end: 20 });
  assert.equal(observed.total?.total, 12); assert.equal(observed.events, 1);
  assert.equal(empty.total?.total, 0); assert.equal(unavailable.total, null); assert.ok(unavailable.reasons.includes('invalid_usage'));
  assert.equal(cumulative.total, null); assert.ok(cumulative.reasons.includes('zero_duration'));
  assert.equal(measureUsage([instant([event(2, 10, 2, 3)])], null)[0].total?.total, 5);
  const [outside] = measureUsage([{ started: 10, ended: 10 }], { start: 0, end: 10 });
  assert.equal(outside.total?.total, 0); assert.deepEqual(outside.reasons, []);
});

test('events outside the phase but inside the run do not affect the phase total', () => {
  const [r] = measureUsage([run([event(1, 5, 10, 1), event(2, 15, 20, 2), event(3, 25, 30, 3)])], { start: 10, end: 20 });
  assert.equal(r.total?.total, 22); assert.equal(r.events, 1); assert.deepEqual(r.reasons, []);
});

test('a discontinuity at a phase boundary quarantines each adjacent phase', () => {
  const bad = { ...run([interval(1, 110, 140, 0, 10), interval(2, 140, 200, 0, 20)], { mode: 'cumulative' }), started: 110, ended: 200 };
  for (const period of [null, { start: 110, end: 140 }, { start: 140, end: 200 }]) {
    const [r] = measureUsage([bad], period);
    assert.equal(r.observed, null); assert.equal(r.total, null); assert.ok(r.reasons.includes('discontinuity'));
  }
  const good = { ...bad, usage: { ...bad.usage, rows: [interval(3, 110, 140, 0, 10), interval(4, 140, 200, 10, 30)] } };
  assert.equal(measureUsage([good], { start: 110, end: 140 })[0].total?.total, 10);
  assert.equal(measureUsage([good], { start: 140, end: 200 })[0].total?.total, 20);
});

test('open event periods require an exclusive completeThrough watermark', () => {
  const open = (rows: Row[], options: Options = {}) => ({ ...run(rows, options), ended: null });
  const period = { start: 10, end: 20 };
  const [covered, missing, short, equal, after, invalid] = measureUsage([
    open([event(1, 15, 3, 2)], { completeThrough: 20 }),
    open([]), open([], { completeThrough: 19 }),
    open([event(2, 20, 1, 1)], { completeThrough: 20 }),
    open([event(3, 21, 1, 1)], { completeThrough: 20 }),
    open([], { completeThrough: -1 })
  ], period);
  assert.equal(covered.total?.total, 5);
  for (const r of [missing, short]) { assert.equal(r.total, null); assert.equal(r.observed, null); }
  assert.ok(missing.reasons.includes('missing_coverage')); assert.ok(short.reasons.includes('incomplete_coverage'));
  for (const r of [equal, after]) { assert.equal(r.observed, null); assert.ok(r.reasons.includes('outside_coverage')); }
  assert.ok(invalid.reasons.includes('invalid_coverage'));
  assert.equal(measureUsage([open([], { completeThrough: 20 })], period)[0].total?.total, 0);
  const cumulative = open([interval(4, 10, 20, 0, 4)], { mode: 'cumulative' });
  assert.equal(measureUsage([cumulative], period)[0].total?.total, 4);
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
    assert.equal(measureUsage([trial], { start: 110, end: 160 })[0].total?.total, 8);
    const beyond = { ...trial, usage: { ...trial.usage, rows: [event(2, 160, 1, 0)] } };
    const [r] = measureUsage([beyond], { start: 110, end: 160 });
    assert.equal(r.observed, null); assert.ok(r.reasons.includes('outside_coverage'));
  }
  const updated = { ...closed, usage: { ...closed.usage, completeThrough: 200 } };
  assert.equal(measureUsage([updated], null)[0].total?.total, 8);
  const closedComplete = { ...closed, usage: { ...closed.usage } };
  delete closedComplete.usage.completeThrough;
  assert.equal(measureUsage([closedComplete], null)[0].total?.total, 8);
  const malformed = { ...closed, usage: { ...closed.usage, completeThrough: null } };
  assert.ok(measureUsage([malformed], null)[0].reasons.includes('invalid_coverage'));
  const instant = { ...run([], { completeThrough: 10 }), started: 10, ended: 10 };
  assert.ok(measureUsage([instant], null)[0].reasons.includes('incomplete_coverage'));
});

test('acceptance cutoffs constrain events in lifetime and phase without losing known earlier work', () => {
  const trial = { ...run([event(1, 142, 6, 2), event(2, 145, 8, 2), event(3, 150, 10, 0)]), started: 140, ended: 160 };
  const [lifetime] = measureUsage([trial], null, [145]);
  assert.equal(lifetime.total?.total, 8); assert.equal(lifetime.events, 1);
  assert.equal(measureUsage([trial], { start: 140, end: 160 }, [145])[0].total?.total, 8);
  assert.equal(measureUsage([trial], { start: 145, end: 160 }, [145])[0].total?.total, 0);
  assert.equal(measureUsage([trial], null, [null])[0].total?.total, 28);
  assert.equal(measureUsage([trial], null)[0].total?.total, 28);
  const instant = { ...run([event(4, 145, 3, 1)]), started: 145, ended: 145 };
  assert.equal(measureUsage([instant], null, [145])[0].total?.total, 0);
  assert.equal(measureUsage([instant], null, [146])[0].total?.total, 4);
});

test('acceptance cutoff retains cumulative lower bound and watermark applies to effective end', () => {
  const cumulative = { ...run([interval(1, 140, 144, 0, 5), interval(2, 144, 150, 5, 10)], { mode: 'cumulative' }), started: 140, ended: 150 };
  const [r] = measureUsage([cumulative], null, [145]);
  assert.equal(r.observed?.total, 5); assert.equal(r.total, null); assert.ok(r.reasons.includes('boundary'));
  assert.equal(measureUsage([cumulative], { start: 140, end: 144 }, [145])[0].total?.total, 5);
  const closed = { ...run([event(3, 142, 6, 2)], { completeThrough: 145 }), started: 140, ended: 160 };
  const open = { ...closed, ended: null };
  for (const trial of [closed, open]) {
    assert.equal(measureUsage([trial], null, [145])[0].total?.total, 8);
    assert.ok(measureUsage([trial], null, [146])[0].reasons.includes('incomplete_coverage'));
  }
});

test('cutoff does not hide conflicting origins and its shape is validated', () => {
  const e = event(1, 150, 6, 2);
  const a = { ...run([event(2, 142, 1, 1), e]), started: 140, ended: 160 };
  const b = { ...run([e]), started: 140, ended: 160 };
  assert.ok(measureUsage([a, b], null, [145, 145])[0].reasons.includes('conflicting_id'));
  assert.throws(() => {
    // @ts-expect-error null は各試行の上限なしを表す要素に限り、配列全体には指定できない。
    measureUsage([a], null, null);
  }, { message: 'invalid_measurement_input' });
  assert.throws(() => {
    // @ts-expect-error 上限の配列を省略できても、個々の要素には undefined を指定できない。
    measureUsage([a], null, [undefined]);
  }, { message: 'invalid_measurement_input' });
  // 長さ、値の範囲、配列の穴は実行時に検査する。
  for (const cutoffs of [[], [145, 146], [NaN], [1.5], new Array<number>(1)]) {
    assert.throws(() => measureUsage([a], null, cutoffs), { message: 'invalid_measurement_input' });
  }
});

test('event coverage datum cannot turn a cumulative interval into a confirmed zero', () => {
  const counter = interval(1, 10, 20, 0, 12);
  const period = { start: 10, end: 20 };
  const baseline = measureUsage([run([counter], { mode: 'cumulative' })], period)[0];
  const withEventCoverage = measureUsage([run([counter], { mode: 'cumulative', completeThrough: -1 })], period)[0];
  assert.equal(baseline.total?.total, 12);
  assert.deepEqual(withEventCoverage, baseline);
  const badEventCoverage = measureUsage([run([event(2, 15, 7, 5)], { completeThrough: -1 })], period)[0];
  assert.equal(badEventCoverage.total, null);
  assert.equal(badEventCoverage.events, 0);
  assert.ok(badEventCoverage.reasons.includes('invalid_coverage'));
});

test('prepared projections retain a snapshot and isolate period-specific overlap decisions', () => {
  const key = id(901), wide = { ...interval(1, 20, 60, 0, 40), counterGeneration: key };
  const narrow = { ...interval(2, 40, 50, 20, 30), counterGeneration: key };
  const safe = { ...interval(3, 65, 75, 0, 8), counterGeneration: id(902) };
  const input = [run([wide, safe], { mode: 'cumulative' }), run([narrow], { mode: 'cumulative' })];
  const prepared = prepareUsage(input);
  const day = { start: 60, end: 75 };
  const expected = [
    { observed: { input: 8, cachedInput: 0, output: 0, reasoning: 0, total: 8 },
      total: null, reasons: ['gap'], events: 1, originIds: [safe.id] },
    { observed: null, total: null, reasons: ['gap'], events: 0, originIds: [] },
  ];
  assert.deepEqual(measureUsage(input, day), expected);
  input[0].usage.rows.length = 0;
  input[0].ended = 1;
  const lifetime = prepared.measure(null);
  assert.equal(lifetime[0].observed?.total, 8);
  assert.ok(lifetime[0].reasons.includes('overlap'));
  assert.deepEqual(prepared.measure(day), expected);
  assert.deepEqual(prepared.measure(null, [20, 40]).map(row => row.originIds), [[], []]);
  assert.deepEqual(prepared.measure(null), lifetime);
});
