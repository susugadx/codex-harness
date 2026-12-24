import type { Period, Counts, UsageRun } from '../scripts/lib/usage-measurement.mjs';
import type { Row, Scope } from './helpers/usage-measurement-fixture.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureUsage, prepareUsage } from '../scripts/lib/usage-measurement.mjs';
import { id, c, event, interval, run, cumulativeRun, cumulativeWindow, scopedWindow, cumulative } from './helpers/usage-measurement-fixture.mts';

test('reset and overflow are never silently assigned', () => {
  const [reset, changedGeneration, overflow] = measureUsage([
    run([interval(1, 0, 100, 9, 2)], { mode: 'cumulative' }),
    run([interval(2, 0, 100, 0, 2, false)], { mode: 'cumulative' }),
    run([event(3, 1, Number.MAX_SAFE_INTEGER, 0), event(4, 2, 1, 0)])
  ], null);
  assert.ok(reset.reasons.includes('reset')); assert.equal(reset.observed, null);
  assert.ok(changedGeneration.reasons.includes('reset')); assert.equal(overflow.observed, null); assert.ok(overflow.reasons.includes('overflow'));
});

test('adjacent cumulative snapshots must agree at the shared boundary', () => {
  const good = run([interval(1, 0, 50, 0, 20), interval(2, 50, 100, 20, 30)], { mode: 'cumulative' });
  const up = run([interval(3, 0, 50, 0, 20), interval(4, 50, 100, 25, 30)], { mode: 'cumulative' });
  const down = run([interval(5, 0, 50, 0, 20), interval(6, 50, 100, 10, 30)], { mode: 'cumulative' });
  const [a, b, d] = [good, up, down].map(record => measureUsage([record], null)[0]);
  assert.equal(a.total?.total, 30);
  for (const r of [b, d]) { assert.equal(r.total, null); assert.equal(r.observed, null); assert.ok(r.reasons.includes('discontinuity')); }
  const [phase] = measureUsage([run([interval(7, 0, 20, 0, 3), interval(8, 20, 50, 3, 9), interval(9, 50, 100, 9, 12)], { mode: 'cumulative' })], { start: 20, end: 50 });
  assert.equal(phase.total?.total, 6);
});

test('a complementary cumulative endpoint retains known usage and overlaps remain unassignable', () => {
  const rows = [interval(1, 0, 10, 0, 3), interval(2, 10, 20, 3, 7), interval(3, 20, 30, 7, 9)];
  rows[2].before = c(null, 0);
  const [r] = measureUsage([run(rows, { mode: 'cumulative' })], { start: 0, end: 30 });
  assert.equal(r.observed?.total, 7);
  assert.equal(r.events, 2);
  assert.equal(r.total, null);
  assert.ok(r.reasons.includes('missing_counts'));
  const [onlyGood] = measureUsage([run(rows, { mode: 'cumulative' })], { start: 0, end: 10 });
  assert.equal(onlyGood.total?.total, 3);
  const overlap = run([interval(4, 0, 10, 0, 3), interval(5, 10, 25, 3, 6), interval(6, 20, 30, 5, 7)], { mode: 'cumulative' });
  assert.equal(measureUsage([overlap], { start: 0, end: 30 })[0].observed?.total, 3);
});

test('an inconsistent overlapping snapshot invalidates a parent-child shared cumulative origin', () => {
  const shared = interval(1, 20, 70, 0, 8);
  const later = interval(3, 80, 100, 8, 11);
  const child = run([shared, later], { mode: 'cumulative' });
  const evaluate = (inner: Row, period: Period | null) => measureUsage([
    run([shared, inner], { mode: 'cumulative', scope: 'inclusive' }), child,
  ], period)[1];
  const aligned = evaluate(interval(2, 30, 50, 2, 7), { start: 20, end: 70 });
  assert.equal(aligned.total?.total, 8);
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
    assert.equal(disjoint.observed?.total, 3);
    assert.deepEqual(disjoint.originIds, [later.id]);
  }
  const separateGeneration = evaluate(interval(2, 75, 79, 8, 1, false), { start: 20, end: 100 });
  assert.equal(separateGeneration.observed?.total, 11);
  assert.deepEqual(separateGeneration.originIds, [shared.id, later.id]);
});

test('known overlapping snapshots cannot increase cache or reasoning more than their totals', () => {
  const shared = { ...interval(1, 20, 70, 0, 8), after: c(8, 8, 4, 4) };
  const inner = { ...interval(2, 30, 50, 3, 4), before: c(3, 3), after: c(4, 4) };
  const evaluate = (other: Row) => measureUsage([
    run([shared, other], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared], { mode: 'cumulative' }),
  ], { start: 20, end: 70 })[1];
  assert.equal(evaluate(inner).total?.total, 16);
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
  assert.equal(child.total?.total, 8);
  assert.deepEqual(child.originIds, [shared.id]);
});

test('conflicting snapshots at an internal timestamp invalidate only intervals containing that timestamp', () => {
  const shared = interval(1, 20, 70, 0, 8);
  const other = interval(4, 80, 100, 8, 11);
  const evaluate = (points: Row[], period: Period | null) => measureUsage([
    run([shared, ...points], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared, other], { mode: 'cumulative' }),
  ], period)[1];
  const normal = [interval(2, 30, 45, 2, 5), interval(3, 30, 55, 2, 6)];
  assert.equal(evaluate(normal, { start: 20, end: 70 }).total?.total, 8);
  const conflict = [normal[0], interval(3, 30, 55, 4, 6)];
  const measured = evaluate(conflict, { start: 20, end: 100 });
  assert.equal(measured.total, null);
  assert.equal(measured.observed?.total, 3);
  assert.deepEqual(measured.originIds, [other.id]);
  const separate = [interval(2, 72, 76, 9, 10), interval(3, 72, 78, 10, 11)];
  assert.equal(evaluate(separate, { start: 20, end: 70 }).total?.total, 8);
});

test('complementary observations at one timestamp constrain the inner counters', () => {
  const shared = { ...interval(1, 20, 70, 0, 20), after: c(20, 0, 10) };
  const point = (n: number, from: number, before: Partial<Counts>) => ({ id: id(n), from, before, to: null, after: null, sameGeneration: false });
  const parentPoints = [point(2, 30, { input: 10, output: 0 }), point(3, 30, { cachedInput: 7 })];
  const evaluate = (last: Counts, points = parentPoints) => measureUsage([
    run([shared, ...points, point(4, 45, last)], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared], { mode: 'cumulative' }),
  ], { start: 20, end: 70 })[1];
  assert.equal(evaluate(c(12, 0, 9)).total?.total, 20);
  const conflict = evaluate(c(12, 0, 10));
  assert.equal(conflict.total, null);
  assert.deepEqual(conflict.originIds, []);
  assert.ok(conflict.reasons.includes('conflicting_id'));
  const impossible = [parentPoints[0], point(3, 30, { cachedInput: 11 })];
  assert.equal(evaluate(c(12, 0, 9), impossible).total, null);
});

test('partial cumulative observations constrain subcounter growth across timestamps', () => {
  const shared = { ...interval(1, 20, 70, 10, 20), before: c(10, 10), after: c(20, 20, 10, 10) };
  const point = (n: number, from: number, before: Partial<Counts>) => ({ id: id(n), from, before, to: null, after: null, sameGeneration: false });
  const evaluate = (prior: Partial<Counts>, later: Partial<Counts>) => measureUsage([
    run([shared, point(2, 30, prior), point(3, 50, later)], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared], { mode: 'cumulative' }),
  ], { start: 20, end: 70 })[1];
  for (const [inner, whole] of [['cachedInput', 'input'], ['reasoning', 'output']]) {
    const consistent = evaluate({ [inner]: 7 }, { [whole]: 17 });
    assert.equal(consistent.total?.total, 20);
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
  const evaluate = (supplementary: Row) => measureUsage([
    run([shared, whole, supplementary], { mode: 'cumulative', scope: 'inclusive' }),
    run([shared], { mode: 'cumulative' }),
  ], { start: 20, end: 70 })[1];
  const resolved = evaluate(output);
  assert.equal(resolved.total?.total, 13);
  assert.deepEqual(resolved.originIds, [shared.id]);
  const invalid = evaluate({ ...output, before: { output: 6 } });
  assert.equal(invalid.total, null);
  assert.deepEqual(invalid.originIds, []);
  assert.ok(invalid.reasons.includes('conflicting_id'));
});

test('a cross-record endpoint conflict affects touching intervals but not later measurements', () => {
  const first = interval(1, 100, 120, 0, 20);
  const next = { ...interval(2, 120, 140, 20, 40), before: c(null, 0) };
  const independent = interval(3, 150, 160, 40, 45);
  const point = (from: number, before: number) => ({ id: id(4), from, to: null, before: c(before, 0), after: null, sameGeneration: false });
  const timed = scopedWindow(100, 160);
  const evaluate = (observation: Row) => measureUsage([
    timed([first, next], 'inclusive'), timed([next, observation], 'inclusive'),
    timed([first, independent], 'exclusive'),
  ], { start: 100, end: 160 })[2];
  const conflict = evaluate(point(120, 25));
  assert.equal(conflict.observed?.total, 5);
  assert.ok(conflict.reasons.includes('conflicting_id'));
  assert.deepEqual(conflict.originIds, [independent.id]);
  for (const consistent of [point(120, 20), point(121, 25)]) {
    const control = evaluate(consistent);
    assert.equal(control.observed?.total, 25);
    assert.deepEqual(control.originIds, [first.id, independent.id]);
  }
});

test('an exact shared endpoint links adjacent observations even if continuity was locally disproved', () => {
  const shared = interval(1, 120, 150, 0, 30);
  const adjacent = interval(2, 150, 166, 30, 46);
  const independent = interval(3, 172, 182, 46, 56);
  const timed = scopedWindow(110, 190);
  const evaluate = (from: number, input: number | null) => measureUsage([
    timed([shared, { id: id(4), from, to: null, before: c(input, 0), after: null, sameGeneration: false }], 'inclusive'),
    timed([shared, adjacent, independent], 'exclusive'),
  ], { start: 120, end: 182 })[1];
  const conflict = evaluate(150, 31);
  assert.equal(conflict.observed?.total, 10);
  assert.deepEqual(conflict.originIds, [independent.id]);
  const interior = evaluate(149, 31);
  assert.equal(interior.observed?.total, 26);
  assert.deepEqual(interior.originIds, [adjacent.id, independent.id]);
  assert.equal(evaluate(150, 30).observed?.total, 56);
});

test('a refuted shared anchor does not carry contradictory evidence into a later interval', () => {
  const bridge = interval(1, 100, 150, 0, 50);
  const later = interval(2, 140, 170, 40, 70);
  const peerRange = interval(3, 110, 166, 10, 80);
  const independent = interval(4, 174, 180, 90, 96);
  const point = (n: number, from: number, value: number | null) => ({ id: id(n), from, to: null, before: c(value, 0), after: null, sameGeneration: false });
  const timed = scopedWindow(90, 190);
  const evaluate = (shared: Row[], value: number | null) => measureUsage([
    timed([...shared, point(5, 120, 20), later], 'inclusive'),
    timed([...shared, peerRange, point(6, 120, value), point(7, 160, 75)], 'inclusive'),
    timed([later, independent], 'exclusive'),
  ], { start: 140, end: 180 })[2];
  for (const valid of [evaluate([bridge], 21), evaluate([], 21)]) {
    assert.equal(valid.observed?.total, 36);
    assert.deepEqual(valid.originIds, [later.id, independent.id]);
  }
  assert.equal(evaluate([bridge], 20).observed?.total, 36);
});

test('a verified generation cannot decrease across disjoint reported intervals', () => {
  const verified = (row: Row) => ({ ...row, counterGeneration: id(901) });
  const earlier = verified(interval(1, 110, 120, 0, 20));
  const later = verified(interval(2, 130, 140, 5, 15));
  const independent = { ...interval(3, 150, 160, 2, 9), counterGeneration: id(902) };
  const timed = cumulativeWindow(100, 170);
  const period = { start: 100, end: 170 };
  const dispute = measureUsage([timed([earlier, independent]), timed([later])], period);
  assert.equal(dispute[0].observed?.total, 7);
  assert.deepEqual(dispute[0].originIds, [independent.id]);
  assert.equal(dispute[1].observed, null);
  const monotonic = { ...later, before: c(25, 0), after: c(35, 0) };
  const consistent = measureUsage([timed([earlier, independent]), timed([monotonic])], period);
  assert.equal(consistent[0].observed?.total, 27);
  assert.equal(consistent[1].observed?.total, 10);
});

test('later regressions in the same generation remain visible after an earlier conflict', () => {
  const verified = (row: Row) => ({ ...row, counterGeneration: id(901) });
  const first = verified(interval(1, 105, 110, 16, 18));
  const middle = verified(interval(2, 115, 120, 19, 20));
  const lower = verified(interval(3, 130, 140, 5, 15));
  const last = verified(interval(4, 150, 160, 16, 19));
  const independent = { ...interval(5, 162, 167, 2, 11), counterGeneration: id(902) };
  const timed = cumulativeWindow(100, 175);
  const period = { start: 100, end: 175 };
  const result = measureUsage([timed([first, middle, lower, last, independent])], period)[0];
  assert.equal(result.observed?.total, 9);
  assert.deepEqual(result.originIds, [independent.id]);
  const monotonicLast = { ...last, before: c(21, 0), after: c(24, 0) };
  const retained = measureUsage([timed([first, middle, lower, monotonicLast, independent])], period)[0];
  assert.equal(retained.observed?.total, 12);
  assert.deepEqual(retained.originIds, [last.id, independent.id]);
});

test('a covering inclusive interval cannot hide conflicting scoped increments', () => {
  const verified = (row: Row) => ({ ...row, counterGeneration: id(901) });
  const earlier = verified(interval(1, 110, 120, 0, 20));
  const incompatible = verified(interval(2, 130, 140, 5, 15));
  const outer = verified(interval(3, 100, 150, 0, 35));
  const timed = scopedWindow(100, 150);
  const period = { start: 100, end: 150 };
  const evaluate = (later: Row, cover: UsageRun[]) => measureUsage([
    timed([earlier], 'exclusive'), timed([later], 'exclusive'), ...cover,
  ], period);
  const inclusive = timed([outer], 'inclusive');
  for (const cover of [[], [inclusive]]) {
    assert.ok(evaluate(incompatible, cover).slice(0, 2).every(row => row.observed === null));
  }
  const consistent = { ...incompatible, before: c(25, 0), after: c(35, 0) };
  assert.deepEqual(evaluate(consistent, [inclusive]).slice(0, 2).map(row => row.observed?.total), [20, 10]);
});

test('an independent counter remains usable when a different field conflicts at the same timestamp', () => {
  const key = id(901);
  const timed = scopedWindow(110, 180);
  const independent = interval(2, 168, 178, 70, 78);
  const period = { start: 120, end: 180 };
  for (const [stable, disputed] of [['input', 'output'], ['output', 'input']]) {
    const later = {
      ...interval(1, 150, 164, 0, 0), counterGeneration: key,
      before: { [stable]: 20, [disputed]: 2 }, after: { [stable]: 34, [disputed]: 2 },
    };
    const point = (n: number, field: string, value: number | null) => ({ id: id(n), from: 140, before: { [field]: value }, counterGeneration: key });
    const anchors = [point(3, disputed, 0), point(4, disputed, 1)];
    const evaluate = (witness: Row) => measureUsage([
      timed([later, independent], 'exclusive'), ...[witness, ...anchors].map(row => timed([row], 'inclusive')),
    ], period)[0];
    const inconsistent = evaluate(point(5, stable, 100));
    assert.equal(inconsistent.observed?.total, 8);
    assert.deepEqual(inconsistent.originIds, [independent.id]);
    const consistent = evaluate(point(5, stable, 10));
    assert.equal(consistent.observed?.total, 22);
    assert.deepEqual(consistent.originIds, [later.id, independent.id]);
  }
});

test('only a regression certain across disputed values constrains measured intervals', () => {
  const key = id(901);
  const range = (values: number[], at: number, field: string, generation: string | null | undefined) => values.map((value, i) => ({
    id: id(i + 4), from: at, before: { [field]: value }, counterGeneration: generation,
  }));
  const timed = scopedWindow(100, 170);
  const independent = { ...interval(3, 141, 147, 2, 8), counterGeneration: id(902) };
  for (const field of ['input', 'output', 'cachedInput', 'reasoning']) {
    const row = (before: number, after: number) => {
      const counts = (n: number) => ({ input: n, output: n, [field]: n });
      return { ...interval(1, 120, 130, 0, 0), before: counts(before), after: counts(after), counterGeneration: key };
    };
    const evaluate = (current: Row, points: Row[]) => {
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
    const values = (t: number | null, n: number | null) => ({ [total]: t, [inner]: n });
    const counts = (t: number | null, n: number) => ({ input: 0, output: 0, ...values(t, n) });
    const view = (at: number, start: [number, number], witnesses: [number | null, number | null][]) => {
      const row = { ...interval(1, 120, 130, 0, 0), counterGeneration: key,
        before: counts(...start), after: counts(start[0] + 2, start[1] + 2) };
      const timed = scopedWindow(100, 170);
      return measureUsage([timed([row], 'exclusive'), ...witnesses.map((reading, i) =>
        timed([{ id: id(i + 2), from: at, before: values(...reading), counterGeneration: key }], 'inclusive'))],
      { start: 120, end: 130 })[0];
    };
    // Neither the total, subcount nor remainder alone proves regression.
    assert.deepEqual(view(110, [2, 1], [[2, 0], [3, 2]]).originIds, [id(1)]);
    const earlier: [number, number][] = [[20, 10], [30, 18]];
    assert.deepEqual(view(110, [40, 32], earlier).originIds, []);
    assert.deepEqual(view(110, [40, 29], earlier).originIds, [id(1)]);
    assert.deepEqual(view(110, [40, 32], [...earlier, [30, null]]).originIds, []);
    for (const witnesses of [[...earlier, [35, null]], [[35, null], ...earlier]] satisfies [number | null, number | null][][]) {
      assert.deepEqual(view(110, [40, 39], witnesses).originIds, [id(1)]);
    }
    assert.deepEqual(view(110, [10, 5], [...earlier, [null, 0]]).originIds, [id(1)]);
    const later: [number, number][] = [[80, 75], [90, 84]];
    assert.deepEqual(view(140, [40, 32], later).originIds, []);
    assert.deepEqual(view(140, [40, 35], later).originIds, [id(1)]);
    assert.deepEqual(view(140, [40, 32], [...later, [null, 90]]).originIds, [id(1)]);
  }
});

test('a missing generation key alone cannot justify different values at a local boundary', () => {
  const first = interval(1, 110, 130, 0, 20);
  const later = interval(2, 130, 150, 0, 10);
  const key = id(901);
  const timed = cumulativeWindow(110, 150);
  const period = { start: 110, end: 150 };
  for (const rows of [[{ ...first, counterGeneration: key }, later], [first, { ...later, counterGeneration: key }]]) {
    const result = measureUsage([timed(rows)], period)[0];
    assert.equal(result.total, null);
    assert.deepEqual(result.originIds, []);
  }
  const consistent = [{ ...first, counterGeneration: key }, { ...later, before: c(20, 0), after: c(30, 0) }];
  assert.equal(measureUsage([timed(consistent)], period)[0].total?.total, 30);
});

test('complementary counts at a local endpoint constrain the subsequent interval', () => {
  const key = id(901);
  const first = { ...interval(1, 110, 130, 0, 10), after: c(10, 0, 8) };
  const later = { ...interval(2, 130, 150, 10, 15), before: c(10, 0, null), after: c(15, 0, 5) };
  const timed = cumulativeWindow(110, 150);
  const period = { start: 110, end: 150 };
  for (const rows of [[{ ...first, counterGeneration: key }, later], [first, { ...later, counterGeneration: key }]]) {
    const result = measureUsage([timed(rows)], period)[0];
    assert.equal(result.total, null);
    assert.ok(!result.originIds.includes(later.id));
    const normalized = { ...rows[1], after: c(15, 0, 10) };
    assert.equal(measureUsage([timed([rows[0], normalized])], period)[0].total?.total, 15);
  }
});

test('a shared original end can corroborate the next interval without linking their ranges', () => {
  const shared = { ...interval(1, 110, 130, 0, 10), after: c(10, 0, null) };
  const next = { ...interval(2, 130, 150, 10, 15), before: c(10, 0, null), after: c(15, 0, 5) };
  const timed = scopedWindow(110, 150);
  const period = { start: 130, end: 150 };
  const evaluate = (cached: number | null) => measureUsage([
    timed([shared, { id: id(3), from: 130, before: c(10, 0, cached) }], 'inclusive'),
    timed([shared, next], 'exclusive'),
  ], period)[1];
  assert.deepEqual(evaluate(8).originIds, []);
  assert.deepEqual(evaluate(3).originIds, [next.id]);
});

test('a known endpoint can constrain its verified generation when the other timestamp is missing', () => {
  const key = id(901);
  const scoped = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const timed = scopedWindow(100, 150);
  const period = { start: 110, end: 140 };
  const evaluate = (partial: Row) => measureUsage([timed([scoped], 'exclusive'), timed([partial], 'inclusive')], period)[0];
  const missingEnd = { id: id(2), from: 120, before: c(25, 0), after: c(35, 0), sameGeneration: true, counterGeneration: key };
  const missingStart = { id: id(3), to: 120, before: c(15, 0), after: c(25, 0), sameGeneration: true, counterGeneration: key };
  for (const partial of [missingEnd, missingStart]) {
    const conflict = evaluate(partial);
    assert.equal(conflict.total, null);
    assert.deepEqual(conflict.originIds, []);
    const independent = evaluate({ ...partial, counterGeneration: id(902) });
    assert.equal(independent.total?.total, 20);
  }
});

test('one measured side with two clocks attests only that reading without continuity', () => {
  const key = id(901);
  const observed = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const independent = { ...interval(3, 143, 149, 0, 6), counterGeneration: id(902) };
  const timed = (rows: Row[], scope: Scope = 'exclusive') => cumulativeRun(100, 150, rows, { scope });
  const view = (records: UsageRun[], period = { start: 110, end: 150 }) => prepareUsage([timed([observed, independent]), ...records]).measure(period)[0];
  for (const [known, other] of [['before', 'after'], ['after', 'before']]) {
    const point = { id: id(2), from: 120, to: 135, [known]: c(25, 0), counterGeneration: key };
    const parent = (row: Row) => timed([row], 'inclusive');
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

test('a known endpoint inside its own trial remains evidence if its other endpoint is outside', () => {
  const key = id(901);
  const scoped = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const extension = { ...interval(2, 140, 160, 25, 30), counterGeneration: key };
  const timed = (row: Row, scope: Scope | undefined, started: number, ended: number | null) => ({ ...run([row], { mode: 'cumulative', scope }), started, ended });
  const period = { start: 110, end: 140 };
  const evaluate = (row: Row) => measureUsage([
    timed(scoped, 'exclusive', 100, 150), timed(row, 'inclusive', 140, 150),
  ], period)[0];
  const conflict = evaluate(extension);
  assert.equal(conflict.total, null);
  assert.deepEqual(conflict.originIds, []);
  const consistent = { ...extension, before: c(20, 0) };
  assert.equal(evaluate(consistent).total?.total, 20);
  assert.equal(evaluate({ ...extension, counterGeneration: id(902) }).total?.total, 20);
});

test('an established local boundary carries subcounter constraints into its adjacent interval', () => {
  const first = { ...interval(1, 110, 120, 10, 12), before: c(10, 0, 8), after: c(12, 0, null) };
  const second = { ...interval(2, 120, 140, 12, 16), before: c(12, 0, null), after: c(16, 0, 5) };
  const timed = cumulativeWindow(110, 140);
  const period = { start: 110, end: 140 };
  const conflict = measureUsage([timed([first, second])], period)[0];
  assert.equal(conflict.total, null);
  assert.deepEqual(conflict.originIds, []);
  const coherent = { ...second, after: c(16, 0, 9) };
  assert.equal(measureUsage([timed([first, coherent])], period)[0].total?.total, 6);
  const reset = measureUsage([timed([
    { ...first, counterGeneration: id(901) }, { ...second, counterGeneration: id(902) },
  ])], period)[0];
  assert.equal(reset.total?.total, 6);
});

test('local adjacent mixed-label intervals keep bound constraints across the whole verified chain', () => {
  const key = id(901);
  const first = { ...interval(1, 110, 130, 10, 12), before: c(10, 0, 8), after: c(12, 0, null) };
  const middle = { ...interval(2, 130, 150, 12, 16), before: c(12, 0, null), after: c(16, 0, null) };
  const last = { ...interval(3, 150, 170, 16, 20), before: c(16, 0, null), after: c(20, 0, 5) };
  const timed = cumulativeWindow(110, 170);
  const period = { start: 110, end: 170 };
  const variants = [
    [first, { ...middle, counterGeneration: key }, last],
    [first, { ...middle, counterGeneration: key }, { ...last, counterGeneration: key }],
    [{ ...first, counterGeneration: key }, { ...middle, counterGeneration: key }, last],
  ];
  for (const rows of variants) {
    const result = measureUsage([timed(rows)], period)[0];
    assert.equal(result.observed?.total, 4);
    assert.deepEqual(result.originIds, [middle.id]);
    const coherent = [...rows.slice(0, 2), { ...rows[2], after: c(20, 0, 9) }];
    assert.equal(measureUsage([timed(coherent)], period)[0].total?.total, 10);
  }
  const separate = measureUsage([timed([
    { ...first, counterGeneration: id(902) }, middle, { ...last, counterGeneration: key },
  ])], period)[0];
  assert.equal(separate.total?.total, 10);
});

test('a verified local point constrains the contiguous unlabelled interval boundary', () => {
  const first = { ...interval(1, 116, 136, 1, 26), before: c(1, 0, 0), after: c(26, 0, null) };
  const next = { ...interval(2, 136, 156, 26, 46), before: c(26, 0, null), after: c(46, 0, 5) };
  const point = { id: id(3), from: 128, before: c(15, 0, 10), counterGeneration: id(901) };
  const independent = { ...interval(4, 160, 167, 0, 7), counterGeneration: id(902) };
  const timed = (rows: Row[], scope: Scope = 'exclusive') => cumulativeRun(110, 170, rows, { scope });
  const period = { start: 116, end: 167 };
  const evaluate = (later: Row, local: Row) => measureUsage([timed([first, later, local, independent])], period)[0];
  const conflict = evaluate(next, point);
  assert.equal(conflict.observed?.total, 7);
  assert.deepEqual(conflict.originIds, [independent.id]);
  const control = { ...next, after: c(46, 0, 12) };
  assert.equal(evaluate(control, point).observed?.total, 52);
  const elsewhere = measureUsage([timed([first, next, independent]), timed([point], 'inclusive')], period)[0];
  assert.equal(elsewhere.observed?.total, 52);
});

test('a key established inside a trial checks its interval without exporting its endpoints', () => {
  const key = id(901), left = interval(1, 10, 40, 100, 145);
  const proof = { id: id(2), from: 25, before: c(120, 0), counterGeneration: key };
  const later = { ...interval(3, 50, 60, 130, 140), counterGeneration: key };
  const evaluate = (row: Row) => measureUsage([run([row, proof], { mode: 'cumulative' }), run([later], { mode: 'cumulative' })], null);
  assert.deepEqual(evaluate(left).map(row => row.observed?.total), [45, 10]);
  assert.deepEqual(evaluate({ ...left, counterGeneration: key }).map(row => row.observed), [null, null]);
});

test('a sparse certified reading does not export locally inferred subcounts at the same coordinate', () => {
  for (const dimension of ['input', 'output']) {
    const reading = (total: number | null, inner: number | null) => dimension === 'input' ? c(total, 0, inner, 0) : c(0, total, 0, inner);
    const key = id(901);
    const unlabelled = { ...interval(1, 110, 140, 0, 0), before: reading(100, 0), after: reading(140, 30) };
    const witness = { id: id(2), from: 125, before: reading(125, null), counterGeneration: key };
    const end = { id: id(3), from: 140, before: reading(140, null), counterGeneration: key };
    const reset = { id: id(4), from: 140, before: reading(0, null), counterGeneration: id(902) };
    const later = { ...interval(5, 150, 160, 0, 0), before: reading(150, 10), after: reading(160, 12), counterGeneration: key };
    const tail = { ...interval(6, 162, 168, 5, 11), counterGeneration: id(903) };
    const timed = (rows: Row[], started: number, ended: number | null) => cumulativeRun(started, ended, rows);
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

test('local continuity checks known counters across missing totals in either direction', () => {
  const key = id(901), other = id(902);
  const timed = cumulativeWindow(110, 170);
  const independent = { ...interval(5, 160, 170, 1, 8), counterGeneration: id(903) };
  for (const input of [true, false]) {
    const reading = (total: number | null, inner: number | null, opposite: number | null = 0) => input ? c(total, opposite, inner) : c(opposite, total, 0, inner);
    const row = (n: number, from: number, to: number, before: Counts, after: Counts) =>
      ({ id: id(n), from, to, before, after, sameGeneration: true });
    for (const reverse of [false, true]) for (const [initial, ending] of [[8, 5], [1, 10]]) {
      // Either the subcount itself or its complement must decrease.
      const first = row(1, 110, 120, reading(10, initial, reverse ? 0 : null), reading(12, null));
      const last = row(2, 120, 140, reading(12, null), reading(16, ending, reverse ? null : 0));
      const period = reverse ? { start: 110, end: 120 } : { start: 120, end: 140 };
      const amount = reverse ? 2 : 4;
      const target = reverse ? first : last;
      const check = (records: Row[], expected: number | null) => {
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
          assert.equal(whole.observed?.total, (expected ?? 0) + 7);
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
    const reading = (total: number | null, inner: number | null, opposite: number | null = 0) => input ? c(total, opposite, inner) : c(opposite, total, 0, inner);
    const first = { ...interval(1, 110, 120, 0, 0), before: reading(10, 8), after: reading(12, null) };
    const middle = { ...interval(2, 120, 130, 0, 0), before: reading(12, null, null), after: reading(13, null, null) };
    const last = { ...interval(3, 130, 140, 0, 0), before: reading(13, null), after: reading(16, 5) };
    const check = (rows: Row[], rejected: boolean) => {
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
