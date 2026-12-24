import type { Period, Cutoffs, UsageRun } from '../scripts/lib/usage-measurement.mjs';
import type { Row, Scope } from './helpers/usage-measurement-fixture.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureUsage, prepareUsage } from '../scripts/lib/usage-measurement.mjs';
import { id, c, interval, run, cumulativeRun, cumulativeWindow, scopedWindow, cumulative } from './helpers/usage-measurement-fixture.mts';

function overlappingIntervals() {
  return {
    a: interval(1, 100, 120, 0, 20),
    b: interval(2, 110, 130, 10, 30),
    disjoint: interval(3, 135, 145, 30, 36),
  };
}

function checkHeldOverlap(a: Row[], b: Row[], extra: UsageRun[], safe: Row) {
  for (const reverse of [false, true]) {
    const trial = (rows: Row[]) => cumulative(reverse ? rows.concat(rows).toReversed() : rows);
    const records = [trial(a), trial(b), ...extra, trial([safe])];
    if (reverse) records.reverse();
    const p = prepareUsage(records);
    for (const [period, cuts] of [[{ start: 100, end: 180 }], [null, records.map(() => 180)]] as const) {
      const { rows, positiveRunIndices } = p.measureWithEvidence(period, cuts);
      const ordered = reverse ? rows.toReversed() : rows;
      assert.deepEqual(ordered.flatMap(row => row.originIds), [safe.id]);
      assert.deepEqual(positiveRunIndices, new Set([reverse ? 0 : rows.length - 1]));
      for (const held of ordered.slice(0, 2)) {
        assert.equal(held.observed, null);
        assert.equal(held.total, null);
        assert.ok(held.reasons.includes('overlap'));
      }
      assert.equal(ordered.at(-1)?.observed?.total, 9);
    }
  }
}

test('overlapping cumulative components are isolated while independent intervals survive', () => {
  const first = interval(1, 0, 10, 0, 5);
  const conflict = interval(2, 20, 40, 5, 9);
  const overlap = interval(3, 30, 50, 7, 10);
  const unrelated = interval(4, 60, 70, 10, 13);
  const main = run([first, conflict, overlap, unrelated], { mode: 'cumulative', complete: false });
  const retry = run([conflict], { mode: 'cumulative', complete: false });
  const [r] = measureUsage([main, retry], { start: 0, end: 80 });
  assert.equal(r.observed?.total, 8); assert.equal(r.events, 2); assert.equal(r.total, null);
  assert.ok(r.reasons.includes('overlap')); assert.ok(r.reasons.includes('conflicting_id'));
  const [partial] = measureUsage([main, retry], { start: 0, end: 30 });
  assert.equal(partial.observed?.total, 5); assert.ok(!partial.reasons.includes('overlap'));
  const [cut] = measureUsage([main, retry], null, [30, 30]);
  assert.equal(cut.observed?.total, 5); assert.ok(!cut.reasons.includes('overlap'));
  const [adjacent] = measureUsage([run([interval(5, 0, 10, 0, 3), interval(6, 10, 20, 3, 8)], { mode: 'cumulative' })], { start: 0, end: 20 });
  assert.equal(adjacent.total?.total, 8);
  const same = interval(7, 0, 10, 0, 3);
  assert.equal(measureUsage([run([same, { ...same }], { mode: 'cumulative' })], { start: 0, end: 10 })[0].total?.total, 3);
});

test('connected overlap groups isolate every member even when one member is otherwise skipped', () => {
  const rows = [interval(1, 0, 10, 0, 2), interval(2, 20, 30, 0, 1, false), interval(3, 25, 35, 1, 2), interval(4, 34, 40, 2, 3), interval(5, 50, 60, 3, 7)];
  const [r] = measureUsage([run(rows, { mode: 'cumulative', complete: false })], { start: 0, end: 60 });
  assert.equal(r.observed?.total, 6); assert.equal(r.events, 2); assert.ok(r.reasons.includes('overlap'));
});

test('unnormalizable overlapping intervals still isolate their valid neighbors', () => {
  const independent = interval(1, 0, 10, 0, 3);
  const good = interval(2, 20, 40, 3, 8);
  const invalid = { ...interval(3, 30, 50, 4, 9), after: c(9, 0, 10) };
  const [r] = measureUsage([run([independent, good, invalid], { mode: 'cumulative', complete: false })], { start: 0, end: 50 });
  assert.equal(r.observed?.total, 3); assert.equal(r.events, 1); assert.ok(r.reasons.includes('overlap'));
  assert.ok(r.reasons.includes('invalid_row'));
});

test('an interval with unknown placement cannot prove other intervals independent', () => {
  const unplaced = { ...interval(2, 20, 30, 3, 5), from: null };
  const [r] = measureUsage([run([interval(1, 0, 10, 0, 3), unplaced], { mode: 'cumulative' })], { start: 0, end: 30 });
  assert.equal(r.observed, null); assert.ok(r.reasons.includes('invalid_row'));
});

test('only an unplaceable cumulative interval that could overlap erases a subtotal', () => {
  const complete = interval(1, 30, 70, 0, 12);
  const options = { mode: 'cumulative' } as const;
  const period = { start: 30, end: 70 };
  const [bounded] = measureUsage([run([
    interval(2, null, 20, 0, 3), complete, interval(3, 80, null, 12, 14),
    interval(4, 80, 80, 14, 14), interval(5, 25, 22, 1, 2), interval(6, 90, 80, 14, 16),
  ], options)], period);
  assert.equal(bounded.observed?.total, 12);
  assert.deepEqual(bounded.originIds, [complete.id]);
  assert.ok(bounded.reasons.includes('invalid_row'));
  for (const unclear of [interval(2, null, 40, 0, 3), interval(3, 55, null, 12, 14), interval(4, 40, 40, 3, 4), interval(5, 80, 20, 3, 4)]) {
    const [uncertain] = measureUsage([run([complete, unclear], options)], period);
    assert.equal(uncertain.observed, null);
    assert.deepEqual(uncertain.originIds, []);
  }
});

test('a shared counter does not count overlapping origins owned by different children', () => {
  const { a, b, disjoint } = overlappingIntervals();
  const timed = scopedWindow(90, 150);
  const childA = timed([a], 'exclusive');
  const childB = timed([b, disjoint], 'exclusive');
  const period = { start: 100, end: 145 };
  const [, first, second] = measureUsage([timed([a, b, disjoint], 'inclusive'), childA, childB], period);
  assert.equal(first.observed, null);
  assert.ok(first.reasons.includes('overlap'));
  assert.equal(second.observed?.total, 6);
  assert.deepEqual(second.originIds, [disjoint.id]);
  assert.ok(second.reasons.includes('overlap'));
  const missing = measureUsage([childA, childB], period);
  assert.ok(missing.every(r => r.reasons.includes('overlap')));
  assert.deepEqual(missing.map(r => r.originIds), [[], [disjoint.id]]);
});

test('cross-owner overlap survives period or acceptance clipping and missing counts', () => {
  const { a, b, disjoint } = overlappingIntervals();
  const timed = scopedWindow(90, 150);
  const evaluate = (first: Row, period: Period | null, cutoffs: Cutoffs | undefined) => measureUsage([
    timed([first, b, disjoint], 'inclusive'), timed([first], 'exclusive'), timed([b, disjoint], 'exclusive'),
  ], period, cutoffs);
  for (const [[first, period, cutoffs], expected, origins] of [
    [[a, { start: 108, end: 145 }], 6, [disjoint.id]],
    [[a, { start: 100, end: 125 }], null, []],
    [[a, null, [150, 150, 125]], null, []],
    [[{ ...a, before: c(null, 0) }, { start: 100, end: 145 }], 6, [disjoint.id]],
    [[{ ...a, before: null }, { start: 100, end: 145 }], 6, [disjoint.id]],
    [[{ ...a, before: undefined }, { start: 100, end: 145 }], 6, [disjoint.id]],
    [[{ ...a, after: null }, { start: 100, end: 145 }], 6, [disjoint.id]],
  ] as const) {
    const [, childA, childB] = evaluate(first, period, cutoffs);
    assert.ok(childA.reasons.includes('overlap'));
    assert.ok(childB.reasons.includes('overlap'));
    assert.deepEqual(childA.originIds, []);
    assert.equal(childB.observed?.total ?? null, expected);
    assert.deepEqual(childB.originIds, origins);
  }
});

test('a verified generation ties different raw intervals across multiple owners', () => {
  const outer = interval(1, 120, 160, 0, 40);
  const inner = interval(2, 125, 153, 3, 33);
  const disjoint = interval(3, 170, 180, 41, 51);
  const point = (n: number, from: number, value: number | null) => ({ id: id(n), from, to: null, before: c(value, 0), after: null, sameGeneration: false });
  const timed = scopedWindow(115, 185);
  const tagged = (row: Row) => ({ ...row, counterGeneration: id(999) });
  const evaluate = (peer: Row, tag: (row: Row) => Row = tagged) => measureUsage([
    timed([outer, inner, point(4, 139, 17)].map(tag), 'inclusive'),
    timed([tag(outer), disjoint], 'exclusive'),
    timed([inner, peer].map(tag), 'inclusive'),
  ], { start: 115, end: 185 })[1];
  const conflict = evaluate(point(5, 139, 18));
  assert.equal(conflict.observed?.total, 10);
  assert.deepEqual(conflict.originIds, [disjoint.id]);
  assert.equal(evaluate(point(5, 139, 18), row => row).observed?.total, 50);
  for (const peer of [point(5, 139, 17), point(5, 161, 100)]) {
    const corresponding = evaluate(peer);
    assert.equal(corresponding.observed?.total, 50);
    assert.deepEqual(corresponding.originIds, [outer.id, disjoint.id]);
  }
});

test('an excluded claimant can still establish that another allocation overlaps', () => {
  const a = interval(1, 100, 120, 0, 20);
  const b = interval(2, 110, 130, 10, 30);
  const timed = scopedWindow(90, 150);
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

test('inclusive observations cannot certify independence for unlabelled overlapping claims', () => {
  const key = id(901), original = interval(1, 110, 140, 0, 30);
  const tagged = { ...interval(2, 130, 160, 20, 50), counterGeneration: key };
  const claimant = { ...interval(3, 115, 125, 5, 15), counterGeneration: key };
  const tail = { ...interval(4, 170, 176, 0, 6), counterGeneration: id(903) };
  const timed = scopedWindow(100, 180);
  const evaluate = (parentRows: Row[], other: Row) => measureUsage([timed(parentRows, 'inclusive'), timed([original], 'exclusive'),
    timed([other, tail], 'exclusive')], null).map(result => result.originIds);
  assert.deepEqual(evaluate([original, tagged], claimant), [[], [], [tail.id]]);
  for (const [rows, other] of [[[tagged], claimant], [[original, { ...tagged, from: 141 }], claimant],
    [[original, tagged], { ...claimant, counterGeneration: id(902) }]] satisfies [Row[], Row][]) {
    assert.deepEqual(evaluate(rows, other), [[], [], [tail.id]]);
  }
});

test('all claimant groups participate in overlap protection regardless of input order', () => {
  const a = interval(1, 100, 125, 0, 25);
  const b = interval(2, 120, 140, 20, 40);
  const conflicting = { id: id(3), from: 110, before: c(30, 0), sameGeneration: false };
  const timed = scopedWindow(90, 150);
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
  const timed = scopedWindow(90, 150);
  const period = { start: 100, end: 140 };
  const runA = timed([a], 'exclusive');
  const same = measureUsage([runA, timed([{ ...b, counterGeneration: id(900) }], 'exclusive')], period);
  assert.ok(same.every(result => result.observed === null && result.reasons.includes('overlap')));
  const distinct = measureUsage([runA, timed([{ ...b, counterGeneration: id(901) }], 'exclusive')], period);
  assert.equal(distinct[0].observed?.total, 25);
  assert.equal(distinct[1].observed?.total, 20);
  const omitted = { ...a, counterGeneration: null };
  const enriched = measureUsage([runA, timed([omitted], 'inclusive')], period);
  assert.equal(enriched[0].observed?.total, 25);
  const disagreement = measureUsage([runA, timed([{ ...a, counterGeneration: id(901) }], 'inclusive')], period);
  assert.equal(disagreement[0].observed, null);
  assert.ok(disagreement[0].reasons.includes('conflicting_id'));
});

test('a missing endpoint only obscures intervals that it might overlap', () => {
  const earlier = interval(1, 110, 120, 0, 20);
  const later = interval(2, 140, 150, 45, 55);
  const incomplete = { ...interval(3, 130, 160, 25, 70), to: null };
  const timed = cumulativeWindow(100, 170);
  const result = measureUsage([timed([earlier, later, incomplete])], { start: 100, end: 170 })[0];
  assert.equal(result.total, null);
  assert.equal(result.observed?.total, 20);
  assert.deepEqual(result.originIds, [earlier.id]);
});

test('generation metadata cannot turn an unplaced cumulative interval into a point', () => {
  const key = id(901);
  const spanning = { ...interval(1, 110, 160, 0, 50), counterGeneration: key };
  const partial = {
    id: id(2), from: 125, before: c(15, 0), to: null, after: c(30, 0), counterGeneration: key,
  };
  const timed = cumulativeWindow(110, 160);
  const period = { start: 110, end: 160 };
  for (const incomplete of [partial, { ...partial, counterGeneration: null },
    { ...partial, after: null, sameGeneration: true }]) {
    const result = measureUsage([timed([spanning, incomplete])], period)[0];
    assert.equal(result.total, null);
    assert.deepEqual(result.originIds, []);
  }
  const point = { ...partial, after: null };
  const covered = measureUsage([timed([spanning, point])], period)[0];
  assert.equal(covered.total?.total, 50);
  assert.deepEqual(covered.originIds, [spanning.id]);
});

test('a partial exclusive claim bounds its unknown side by its own trial window', () => {
  const key = id(901);
  const complete = { ...interval(1, 110, 140, 0, 30), counterGeneration: key };
  const withStart = { id: id(2), from: 120, before: c(10, 0), sameGeneration: true, counterGeneration: key };
  const withEnd = { id: id(3), to: 130, after: c(20, 0), sameGeneration: true, counterGeneration: key };
  const timed = cumulativeWindow(100, 170);
  const period = { start: 110, end: 165 };
  const evaluate = (partial: Row) => measureUsage([timed([complete]), timed([partial])], period)[0];
  for (const claim of [withStart, withEnd]) {
    const overlap = evaluate(claim);
    assert.equal(overlap.observed, null);
    assert.ok(overlap.reasons.includes('overlap'));
    assert.equal(evaluate({ ...claim, counterGeneration: id(902) }).observed?.total, 30);
  }
  assert.equal(evaluate({ ...withStart, from: 145, before: c(35, 0) }).observed?.total, 30);
  assert.equal(evaluate({ ...withEnd, to: 105, after: c(0, 0) }).observed?.total, 30);
  const tail = { ...interval(4, 160, 166, 0, 6), counterGeneration: id(903) };
  const view = (claim: Row) => measureUsage([timed([complete]), timed([claim]), timed([tail])], null).map(row => row.originIds);
  for (const claim of [{ ...withStart, sameGeneration: undefined, after: c(60, 0) },
    { ...withEnd, sameGeneration: undefined, before: c(0, 0) }]) {
    const remaining = 'from' in claim && claim.from ? [] : [tail.id];
    assert.deepEqual(view(claim), [[], [], remaining]);
    const separated = 'from' in claim && claim.from ? { ...claim, from: 140, before: c(30, 0) } : { ...claim, to: 110, after: c(0, 0) };
    assert.deepEqual(view(separated), [[complete.id], [], remaining]);
    for (const variant of [{ counterGeneration: id(902) }, { sameGeneration: false }]) {
      assert.deepEqual(view({ ...claim, ...variant }), [[], [], remaining]);
    }
  }
});

test('a shared original point inside two separate claims keeps their overlap unassignable', () => {
  const a = interval(1, 110, 135, 0, 25);
  const b = interval(2, 125, 150, 15, 40);
  const independent = interval(3, 155, 165, 50, 60);
  const point = { id: id(4), from: 130, before: c(20, 0) };
  const timed = cumulativeWindow(105, 170);
  const period = { start: 110, end: 165 };
  const evaluate = (right: Row) => measureUsage([timed([a, point]), timed([b, independent, right])], period);
  const overlap = evaluate(point);
  assert.equal(overlap[0].observed, null);
  assert.equal(overlap[1].observed?.total, 10);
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

test('an exclusive interval extending outside its trial can still overlap inside the window', () => {
  const key = id(901);
  const extension = { ...interval(1, 100, 140, 0, 40), counterGeneration: key };
  const isolated = { ...interval(2, 120, 135, 25, 35), counterGeneration: key };
  const timed = (rows: Row[], started: number, ended: number | null) => cumulativeRun(started, ended, rows);
  const period = { start: 110, end: 140 };
  const evaluate = (row: Row) => measureUsage([timed([row], 110, 150), timed([isolated], 115, 145)], period);
  const overlap = evaluate(extension);
  assert.ok(overlap[0].reasons.includes('outside_run'));
  assert.equal(overlap[1].observed, null);
  assert.ok(overlap[1].reasons.includes('overlap'));
  assert.equal(evaluate({ ...extension, counterGeneration: id(902) })[1].observed?.total, 10);
  assert.ok(evaluate({ ...extension, to: 155 })[1].reasons.includes('overlap'));
});

test('a completed placement preserves an unkeyed claim within the partial owner window', () => {
  const outer = interval(1, 110, 140, 0, 30);
  const inside = interval(2, 120, 130, 10, 20);
  const stopped = { ...outer, to: null };
  const timed = (rows: Row[], scope: Scope | undefined, started: number, ended: number | null) => cumulativeRun(started, ended, rows, { scope });
  const period = { start: 105, end: 150 };
  const parent = timed([outer, inside], 'inclusive', 105, 150);
  const scoped = timed([inside], 'exclusive', 115, 140);
  const evaluate = (ended: number | null) => measureUsage([parent, timed([stopped], 'exclusive', 105, ended), scoped], period)[2];
  assert.equal(evaluate(135).observed, null);
  assert.equal(evaluate(120).observed?.total, 10);
});

test('a verified point inside a claim supplies its possible overlap generation', () => {
  const key = id(901);
  const wide = interval(1, 110, 140, 0, 30);
  const narrow = { ...interval(2, 120, 135, 10, 25), counterGeneration: key };
  const point = { id: id(3), from: 125, before: c(15, 0), counterGeneration: key };
  const timed = cumulativeWindow(105, 150);
  const period = { start: 110, end: 140 };
  const evaluate = (witness: Row, scoped = narrow) => measureUsage([timed([wide, witness]), timed([scoped])], period);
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
  const timed = cumulativeWindow(105, 165);
  const period = { start: 110, end: 160 };
  const evaluate = (candidate: Row) => measureUsage([timed([unkeyed, keyed]), timed([candidate])], period);
  const overlapping = evaluate(other);
  assert.equal(overlapping[0].observed?.total, 20);
  assert.deepEqual(overlapping[0].originIds, [keyed.id]);
  assert.equal(overlapping[1].observed, null);
  assert.ok(overlapping[1].reasons.includes('overlap'));
  assert.deepEqual(evaluate({ ...other, counterGeneration: id(902) }).map(r => r.originIds), [[keyed.id], []]);
});

test('partial point witnesses cannot certify independence for overlapping unkeyed origins', () => {
  const key = id(901), original = interval(1, 110, 140, 0, 30);
  const claimant = { ...interval(2, 120, 135, 10, 25), counterGeneration: key };
  const tail = { ...interval(3, 160, 166, 0, 6), counterGeneration: id(903) };
  const timed = (rows: Row[], scope: Scope | undefined, started = 105, ended = 170) => cumulativeRun(started, ended, rows, { scope });
  const view = (copy: Row, parentOriginal = original, extra: UsageRun[] = []) =>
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

test('only distinct directly verified keys establish independence for overlapping claims across trials', () => {
  const first = interval(1, 110, 135, 0, 25);
  const second = interval(2, 120, 140, 10, 30);
  const tail = interval(3, 145, 154, 30, 39);
  const key = id(901), other = id(902);
  for (const [a, b, independent] of [
    [undefined, undefined, false], [undefined, key, false], [undefined, other, false],
    [key, undefined, false], [key, key, false], [key, other, true],
    [other, undefined, false], [other, key, true], [other, other, false],
  ] as const) {
    const x = { ...first, counterGeneration: a }, y = { ...second, counterGeneration: b };
    for (const reverse of [false, true]) {
      const records = [cumulative([x, x]), cumulative([y, tail])];
      if (reverse) records.reverse();
      const p = prepareUsage(records);
      const result = p.measureWithEvidence({ start: 100, end: 180 });
      assert.deepEqual(p.measureWithEvidence(null, [180, 180]), result);
      const rows = reverse ? result.rows.toReversed() : result.rows;
      assert.deepEqual(rows.map(row => row.originIds), independent ? [[x.id], [y.id, tail.id]] : [[], [tail.id]]);
      assert.equal(rows[1].observed?.total, independent ? 29 : 9);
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
  const observed = (rows: Row[], scope?: Scope) => ({ ...cumulative(rows, scope), ended: 150 });
  function check(subjects: ReturnType<typeof observed>[], target: Row, expected: number) {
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
      assert.deepEqual(rows.at(-1)?.originIds, [safe.id]);
      assert.deepEqual(rows.at(-2)?.originIds, expected === 7 ? [] : [other.id]);
      assert.equal(rows.at(-2)?.reasons.includes('overlap'), expected === 7);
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
    [115, 115, true], [119, 113, true], [130, 105, true], [150, 148, false], [103, 100, false], [180, 175, false]] as const) {
    const invalid = { ...interval(3, from, to, 100, 0), counterGeneration: key };
    for (const input of [[invalid, row, safe], [row, invalid, safe], [row, safe, invalid, invalid]]) {
      const prepared = prepareUsage([cumulative(input)]);
      const day = prepared.measureWithEvidence(period);
      assert.deepEqual(prepared.measureWithEvidence(null, [175]), day);
      const [view] = day.rows;
      assert.equal(view.total, null);
      assert.ok(view.reasons.includes('invalid_row'));
      assert.equal(view.observed?.total, affected ? 7 : 17);
      assert.deepEqual(view.originIds, affected ? [safe.id] : [row.id, safe.id]);
      assert.deepEqual(day.positiveRunIndices, new Set([0]));
      const independent = measureUsage([cumulative([invalid]), cumulative([row, safe])], period)[1];
      assert.equal(independent.observed?.total, 17);
    }
  }
});
