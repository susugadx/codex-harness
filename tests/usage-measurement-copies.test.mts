import type { UsageRun } from '../scripts/lib/usage-measurement.mjs';
import type { Row, Scope } from './helpers/usage-measurement-fixture.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureUsage, prepareUsage } from '../scripts/lib/usage-measurement.mjs';
import { id, c, interval, run, cumulativeRun, cumulativeWindow, scopedWindow, cumulative } from './helpers/usage-measurement-fixture.mts';

test('copies check continuity against scoped readings and resets within their own shared original', () => {
  const original = interval(1, 110, 140, 0, 30), tail = { ...interval(2, 150, 156, 40, 46), counterGeneration: id(902) };
  const timed = scopedWindow(100, 165);
  const point = (n: number, value: number | null) => ({ id: id(n), from: 125, before: c(value, 0) });
  const reset = interval(5, 120, 125, 8, 13, false);
  for (const generation of [undefined, id(901)]) {
    const shared = { ...original, counterGeneration: generation };
    const evaluate = (left: Row[], right: Row[], isolated: Row[] = []) => measureUsage([timed([shared, ...left], 'inclusive'),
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

test('reimporting an original point keeps its verified counter evidence', () => {
  const scoped = { ...interval(1, 120, 155, 0, 35), counterGeneration: id(901) };
  const independent = interval(2, 165, 175, 60, 70);
  const point = { id: id(3), from: 140, before: c(40, 0), counterGeneration: scoped.counterGeneration };
  const timed = scopedWindow(110, 180);
  const primary = timed([scoped, independent], 'exclusive');
  const evidence = timed([point], 'inclusive');
  const period = { start: 120, end: 175 };
  for (const copies of [[], [evidence], [timed([{ ...point, counterGeneration: null }], 'inclusive')]]) {
    const observed = measureUsage([primary, ...copies, evidence], period)[0];
    assert.equal(observed.observed?.total, 10);
    assert.deepEqual(observed.originIds, [independent.id]);
  }
  const otherCounter = timed([{ ...point, counterGeneration: id(902) }], 'inclusive');
  assert.equal(measureUsage([primary, otherCounter], period)[0].observed?.total, 45);
});

test('completing a key on the same original does not duplicate its interval', () => {
  const row = { ...interval(1, 110, 150, 5, 25), counterGeneration: id(901) };
  const earlierCopy = { ...row, counterGeneration: null };
  const timed = cumulativeWindow(110, 150);
  const period = { start: 110, end: 150 };
  for (const copies of [[row, earlierCopy], [earlierCopy, row]]) {
    const result = measureUsage([timed(copies)], period)[0];
    assert.equal(result.total?.total, 20);
    assert.deepEqual(result.originIds, [row.id]);
  }
  const contradictory = { ...row, counterGeneration: id(902) };
  const rejected = measureUsage([timed([row, contradictory])], period)[0];
  assert.equal(rejected.observed, null);
  assert.ok(rejected.reasons.includes('conflicting_id'));
});

test('an original with conflicting values still supplies a verified interval for overlap detection', () => {
  const verified = (row: Row) => ({ ...row, counterGeneration: id(901) });
  const recorded = verified(interval(1, 110, 130, 0, 20));
  const competing = verified(interval(2, 120, 140, 10, 30));
  const changed = { ...recorded, after: c(21, 0) };
  const timed = cumulativeWindow(110, 140);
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

test('verified coordinates preserve conflicting original endpoint evidence for neighboring intervals', () => {
  const key = id(901);
  const first = { ...interval(1, 110, 130, 0, 20), counterGeneration: key };
  const later = { ...interval(2, 130, 150, 20, 40), counterGeneration: key };
  const copy = { ...first, after: c(21, 0) };
  const independent = interval(3, 155, 162, 60, 67);
  const timed = scopedWindow(105, 170);
  const period = { start: 130, end: 162 };
  const evaluate = (row: Row) => measureUsage([
    timed([first], 'inclusive'), timed([row], 'inclusive'), timed([later, independent], 'exclusive'),
  ], period)[2];
  const disputed = evaluate(copy);
  assert.equal(disputed.observed?.total, 7);
  assert.deepEqual(disputed.originIds, [independent.id]);
  assert.equal(evaluate(first).observed?.total, 27);
});

test('an out-of-window copy does not revoke verified coordinates used for overlap protection', () => {
  const a = interval(1, 110, 130, 0, 20);
  const b = interval(2, 120, 140, 10, 30);
  const timed = (rows: Row[], scope: Scope | undefined, started = 105) => cumulativeRun(started, 145, rows, { scope });
  const parent = timed([a, b], 'inclusive');
  const childA = timed([a], 'exclusive');
  const childB = timed([b], 'exclusive');
  const outOfWindow = timed([a], 'inclusive', 131);
  const period = { start: 105, end: 145 };
  for (const records of [[parent, childA, childB], [outOfWindow, parent, childA, childB], [parent, childA, outOfWindow, childB]]) {
    const allocation = measureUsage(records, period).at(-1);
    assert.ok(allocation);
    assert.equal(allocation.observed, null);
    assert.ok(allocation.reasons.includes('overlap'));
  }
  assert.equal(measureUsage([outOfWindow, childB], period)[1].observed?.total, 20);
});

test('a numeric contradiction in an untagged parent leaves verified overlap placement intact', () => {
  const a = interval(1, 110, 150, 0, 40);
  const b = interval(2, 125, 145, 15, 35);
  const independent = interval(3, 160, 170, 41, 51);
  const timed = scopedWindow(105, 175);
  const parent = (...supplementary: Row[]) => timed([a, b, ...supplementary], 'inclusive');
  const childB = timed([b, independent], 'exclusive');
  const point = { id: id(4), from: 150, before: c(41, 0) };
  const duplicate = { ...a, after: c(41, 0) };
  const period = { start: 105, end: 175 };
  for (const inclusive of [parent(), parent(point), parent(duplicate)]) {
    const result = measureUsage([inclusive, timed([a], 'exclusive'), childB], period)[2];
    assert.equal(result.observed?.total, 10);
    assert.deepEqual(result.originIds, [independent.id]);
    assert.ok(result.reasons.includes('overlap'));
  }
  assert.deepEqual(measureUsage([timed([a], 'exclusive'), childB], period)[1].originIds, [independent.id]);
});

test('conflict in the untimed value of an incomplete original does not erase its verified endpoint', () => {
  const key = id(901);
  const scoped = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const only = interval(2, 150, 160, 40, 48);
  const partial = { id: id(3), from: 120, before: c(25, 0), after: c(35, 0), sameGeneration: true, counterGeneration: key };
  const copy = { ...partial, after: c(36, 0) };
  const timed = scopedWindow(100, 170);
  const period = { start: 110, end: 160 };
  for (const evidence of [[partial], [partial, copy], [copy, partial]]) {
    const result = measureUsage([
      timed([scoped, only], 'exclusive'), ...evidence.map(row => timed([row], 'inclusive')),
    ], period)[0];
    assert.equal(result.observed?.total, 8);
    assert.deepEqual(result.originIds, [only.id]);
  }
});

test('a refuted original cannot certify its endpoints by reimporting its continuity assertion', () => {
  const g = id(901), h = id(902);
  const refuted = { ...interval(1, 110, 140, 100, 130), counterGeneration: g };
  const point = { id: id(2), from: 124, before: c(8, 0), counterGeneration: h };
  const subsequent = { ...interval(3, 151, 163, 20, 26), counterGeneration: g };
  const tail = { ...interval(4, 165, 174, 0, 9), counterGeneration: id(903) };
  const timed = (rows: Row[], scope: Scope = 'exclusive') => cumulativeRun(100, 175, rows, { scope });
  const evaluate = (source: Row[], others: UsageRun[], target: Row = subsequent, expected = [target.id, tail.id]) => {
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
  for (const [clock, side, at] of [['from', 'before', 110], ['to', 'after', 140]] as const) {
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
  const timed = cumulativeWindow(100, 150);
  const period = { start: 105, end: 145 };
  const evaluate = (key: string | null | undefined) => measureUsage([
    timed([first]), timed([dispute]), timed([{ ...claimant, counterGeneration: key }]),
  ], period)[2];
  for (const key of [first.counterGeneration, dispute.counterGeneration]) {
    const overlap = evaluate(key);
    assert.equal(overlap.observed, null);
    assert.ok(overlap.reasons.includes('overlap'));
  }
  assert.ok(evaluate(id(903)).reasons.includes('overlap'));
});

test('a partially dated copy cannot revoke a confirmed interval position', () => {
  const key = id(901);
  const a = { ...interval(1, 110, 140, 0, 30), counterGeneration: key };
  const claim = { ...interval(2, 120, 150, 10, 40), counterGeneration: key };
  const missingEnd = { ...a, to: null };
  const missingStart = { ...a, from: null };
  const timed = cumulativeWindow(105, 160);
  const period = { start: 110, end: 150 };
  for (const copies of [[a, missingEnd], [missingEnd, a], [missingStart, a]]) {
    const result = measureUsage([...copies.map(row => timed([row])), timed([claim])], period)[2];
    assert.equal(result.observed, null);
    assert.ok(result.reasons.includes('overlap'));
  }
  const uncertain = measureUsage([timed([a]), timed([{ ...missingEnd, from: 111 }]), timed([claim])], period)[2];
  assert.ok(uncertain.reasons.includes('overlap'));
});

test('a verified endpoint key can protect the same original coordinates supplied by another record', () => {
  const firstKey = id(901), secondKey = id(902);
  const whole = { ...interval(1, 115, 145, 0, 30), counterGeneration: firstKey };
  const witness = { ...whole, counterGeneration: secondKey };
  const claim = { ...interval(2, 135, 156, 20, 42), counterGeneration: secondKey };
  const timed = (rows: Row[], scope: Scope | undefined, started: number, ended: number | null) => cumulativeRun(started, ended, rows, { scope });
  const period = { start: 110, end: 160 };
  const evaluate = (row: Row, started: number, ended: number | null) => measureUsage([
    timed([whole], 'exclusive', 105, 160),
    timed([row], 'inclusive', started, ended),
    timed([claim], 'exclusive', 110, 165),
  ], period)[2];
  for (const window of [[125, 155], [110, 140], [105, 150]] satisfies [number, number][]) {
    const overlap = evaluate(witness, ...window);
    assert.equal(overlap.observed, null);
    assert.ok(overlap.reasons.includes('overlap'));
  }
  assert.equal(evaluate(witness, 120, 140).observed?.total, 22);
});

test('combined placement cannot extend an exclusive claim past its own trial window', () => {
  const key = id(901);
  const whole = { ...interval(1, 110, 140, 0, 30), counterGeneration: key };
  const left = { ...whole, to: null };
  const right = { ...whole, from: null };
  const isolated = { ...interval(2, 121, 129, 10, 20), counterGeneration: key };
  const timed = (rows: Row[], scope: Scope | undefined, started: number, ended: number | null) => cumulativeRun(started, ended, rows, { scope });
  const period = { start: 110, end: 145 };
  const exclusiveLeft = timed([left], 'exclusive', 100, 120);
  const exclusiveRight = timed([right], 'exclusive', 130, 150);
  const include = timed([whole], 'inclusive', 100, 150);
  const child = timed([isolated], 'exclusive', 120, 130);
  for (const evidence of [[exclusiveLeft, exclusiveRight], [exclusiveRight, exclusiveLeft], [include, exclusiveLeft]]) {
    const result = measureUsage([...evidence, child], period).at(-1);
    assert.ok(result);
    assert.equal(result.observed?.total, 10);
    assert.deepEqual(result.originIds, [isolated.id]);
  }
  for (const evidence of [
    [include, timed([left], 'exclusive', 100, 135)],
    [timed([whole], 'exclusive', 100, 150), exclusiveLeft],
  ]) {
    const result = measureUsage([...evidence, child], period).at(-1);
    assert.ok(result);
    assert.equal(result.observed, null);
    assert.ok(result.reasons.includes('overlap'));
  }
});

test('a generation evidenced by another copy protects the exclusive placement from double counting', () => {
  const key = id(901);
  const claim = interval(1, 110, 140, 0, 30);
  const linked = { ...interval(2, 140, 160, 30, 50), counterGeneration: key };
  const other = { ...interval(3, 125, 135, 15, 25), counterGeneration: key };
  const unrelated = interval(4, 165, 175, 50, 55);
  const timed = scopedWindow(105, 180);
  const period = { start: 110, end: 175 };
  const evaluate = (copy: Row, competitor: Row) => measureUsage([
    timed([copy, linked], 'inclusive'), timed([claim], 'exclusive'), timed([competitor, unrelated], 'exclusive'),
  ], period);
  const overlap = evaluate(claim, other);
  assert.equal(overlap[1].observed, null);
  assert.equal(overlap[2].observed?.total, 5);
  assert.deepEqual(overlap[2].originIds, [unrelated.id]);
  assert.deepEqual(evaluate({ ...claim, id: id(5) }, other)[2].originIds, [unrelated.id]);
  assert.deepEqual(evaluate(claim, { ...other, counterGeneration: id(902) })[2].originIds, [unrelated.id]);
});

test('a misplaced copy cannot borrow the original generation for numeric evidence', () => {
  const key = id(901);
  const original = { ...interval(1, 110, 130, 0, 20), counterGeneration: key };
  const wrong = interval(1, 115, 170, 100, 105);
  const observed = { ...interval(2, 140, 150, 25, 35), counterGeneration: key };
  const timed = (rows: Row[], scope: Scope | undefined, ended: number | null) => cumulativeRun(100, ended, rows, { scope });
  const period = { start: 110, end: 150 };
  const evaluate = (evidence: Row[]) => measureUsage([
    timed([original], 'inclusive', 150), timed(evidence, 'inclusive', 150), timed([observed], 'exclusive', 160),
  ], period)[2];
  assert.equal(evaluate([wrong]).observed?.total, 10);
  const verified = { id: id(3), from: 115, before: c(100, 0), counterGeneration: key };
  assert.equal(evaluate([wrong, verified]).observed, null);
});

test('a partial copy cannot use another row to narrow the uncertain side within its trial', () => {
  const first = interval(1, 110, 120, 0, 10);
  const second = interval(2, 120, 130, 10, 20);
  const partial = { ...first, to: null };
  const timed = cumulativeWindow(110, 130);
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

test('a coordinate-incompatible copy cannot assign its key back to the original', () => {
  const key = id(901);
  const original = interval(1, 110, 130, 100, 105);
  const outOfWindow = { ...interval(1, 115, 170, 10, 20), counterGeneration: key };
  const target = { ...interval(2, 140, 150, 25, 35), counterGeneration: key };
  const independent = { ...interval(3, 155, 161, 0, 6), counterGeneration: id(902) };
  const timed = (rows: Row[], scope: Scope | undefined, ended: number | null) => cumulativeRun(100, ended, rows, { scope });
  const period = { start: 110, end: 165 };
  const first = timed([original], 'inclusive', 150), wrong = timed([outOfWindow], 'inclusive', 145);
  const uncertain = timed([target, independent], 'exclusive', 170);
  for (const records of [[first, wrong], [wrong, first]]) {
    const result = measureUsage([...records, uncertain], period).at(-1);
    assert.ok(result);
    assert.equal(result.observed?.total, 16);
    assert.deepEqual(result.originIds, [target.id, independent.id]);
  }
  const matching = timed([{ ...original, counterGeneration: key }], 'inclusive', 145);
  assert.equal(measureUsage([first, matching, uncertain], period).at(-1)?.observed?.total, 6);
});

test('an out-of-window point copy cannot revoke an original interval placement in either order', () => {
  const key = id(901);
  const original = { ...interval(1, 110, 140, 0, 30), counterGeneration: key };
  const point = { id: original.id, from: 160, before: c(50, 0), counterGeneration: key };
  const competing = { ...interval(2, 120, 135, 10, 25), counterGeneration: key };
  const independent = interval(3, 145, 155, 30, 37);
  const timed = (rows: Row[], scope: Scope | undefined, ended: number | null) => cumulativeRun(100, ended, rows, { scope });
  const stale = timed([point], 'inclusive', 145);
  const declared = timed([original], 'exclusive', 155);
  const observed = timed([competing, independent], 'exclusive', 165);
  const period = { start: 105, end: 155 };
  for (const records of [[stale, declared], [declared, stale]]) {
    const report = measureUsage([...records, observed], period).at(-1);
    assert.ok(report);
    assert.equal(report.observed?.total, 7);
    assert.deepEqual(report.originIds, [independent.id]);
    assert.ok(report.reasons.includes('overlap'));
  }
});

test('a matching exclusive copy retains its confirmed footprint only within its own window', () => {
  const outer = interval(1, 110, 140, 100, 130), inner = interval(2, 125, 135, 115, 125);
  const tail = { ...interval(3, 162, 168, 5, 11), counterGeneration: id(902) };
  const timed = (rows: Row[], started: number, ended: number | null, scope: Scope = 'exclusive') =>
    ({ ...run(rows, { mode: 'cumulative', scope }), started, ended });
  const evaluate = (copy: Row, start: number, end: number, scope?: Scope) => {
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
      assert.equal(report[2].observed?.total, 10);
    }
  }
});

test('partially timed copies rely on their own trial and never on a sibling to complete a range', () => {
  const key = id(901), whole = { ...interval(1, 110, 145, 0, 35), counterGeneration: key };
  const competitor = { ...interval(2, 124, 135, 14, 25), counterGeneration: key };
  const tail = { ...interval(3, 162, 168, 0, 6), counterGeneration: id(902) };
  const timed = (rows: Row[], scope: Scope | undefined, started: number, ended: number | null) => cumulativeRun(started, ended, rows, { scope });
  const evaluate = (copy: Row, window: readonly [number, number], original = whole) => {
    const prepared = prepareUsage([timed([original], 'inclusive', 100, 170), timed([copy], 'exclusive', ...window),
      timed([competitor, tail], 'exclusive', 105, 175)]);
    const daily = prepared.measure({ start: 105, end: 175 });
    assert.deepEqual(prepared.measure(null, [175, 175, 175])[2].originIds, daily[2].originIds);
    return daily[2].originIds;
  };
  for (const sameGeneration of [undefined, true]) {
    for (const [missing, at, window, touching] of [
      ['to', 'from', [120, 180], [135, 180]], ['from', 'to', [100, 140], [100, 124]],
    ] as const) {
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
  const timed = (rows: Row[], scope: Scope | undefined, started: number, ended: number | null) => cumulativeRun(started, ended, rows, { scope });
  for (const [firstSide, secondSide, start] of [['to', 'from', 145], ['from', 'to', 109]] as const) {
    const contender = { ...interval(2, start, start + 10, start - 100, start - 90), counterGeneration: key };
    for (const a of [undefined, true]) for (const b of [undefined, true]) {
      const claim = { ...full, [firstSide]: null, sameGeneration: a };
      const opposite = { ...full, [secondSide]: null, sameGeneration: b, counterGeneration: other };
      const view = (copy: Row, complete: Row[] = [], window: [number, number] = [100, 170]) => measureUsage([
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

test('a partial copy preserves uncertainty even when a parent reports both coordinates', () => {
  const first = { ...interval(1, 110, 130, 0, 20), counterGeneration: id(901) };
  const later = { ...interval(2, 130, 150, 20, 40), counterGeneration: id(901) };
  const timed = scopedWindow(110, 150);
  for (const [given, adjacent, missing, known] of [[first, later, 'to', 'from'], [later, first, 'from', 'to']] as const) {
    const partial = { ...given, [missing]: null, sameGeneration: undefined };
    const view = (parents: Row[], copy: Row = partial) => measureUsage([timed(parents, 'inclusive'), timed([copy, adjacent], 'exclusive')],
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

test('a reimport can claim a verified original interval without attesting continuity or its readings', () => {
  const g = id(901), h = id(902);
  const whole = { ...interval(1, 110, 145, 0, 35), counterGeneration: g };
  const copy = { ...whole, sameGeneration: undefined };
  const inside = { ...interval(2, 124, 135, 14, 25), counterGeneration: g };
  const tail = { ...interval(3, 160, 166, 0, 6), counterGeneration: id(903) };
  const timed = (rows: Row[], scope: Scope | undefined, started: number, ended: number | null) => cumulativeRun(started, ended, rows, { scope });
  const view = ({ claimant = copy, source = whole, competitor = inside, window = [100, 175], reverse = false }:
    { claimant?: Row; source?: Row; competitor?: Row; window?: readonly [number, number]; reverse?: boolean }) => {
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
    for (const window of [[115, 175], [100, 135], [125, 134]] as const) {
      assert.deepEqual(view({ window, reverse }).observed.originIds, [tail.id]);
    }
    for (const window of [[100, 110], [145, 175], [100, 124], [135, 175]] as const) {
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
  const check = (first: Row[], expected: string[][], supplement: UsageRun[] = [], second: Row[] = [b]) => {
    for (const reverse of [false, true]) {
      const trial = (rows: Row[]) => cumulative(reverse ? rows.concat(rows).toReversed() : rows);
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
