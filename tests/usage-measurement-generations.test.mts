import type { UsageRun } from '../scripts/lib/usage-measurement.mjs';
import type { Row, Scope, Source } from './helpers/usage-measurement-fixture.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureUsage, prepareUsage } from '../scripts/lib/usage-measurement.mjs';
import { id, c, interval, run, cumulativeRun, cumulativeWindow, scopedWindow, cumulative } from './helpers/usage-measurement-fixture.mts';

function disputedGeneration() {
  const key = id(901);
  return {
    key,
    range: { ...interval(1, 120, 145, 25, 45), counterGeneration: key },
    interior: { id: id(3), from: 135, before: c(80, 0) },
    target: { ...interval(4, 160, 175, 60, 75), counterGeneration: key },
    independent: { ...interval(5, 178, 185, 0, 7), counterGeneration: id(902) },
  };
}

test('a reset observation links exact endpoints across owners, including complementary counts', () => {
  const reset = { ...interval(1, 110, 130, 50, 0, false), after: c(null, 0) };
  const adjacent = interval(2, 130, 150, 20, 43);
  const later = interval(3, 160, 165, 43, 48);
  const timed = scopedWindow(100, 170);
  const evaluate = (parentRows: Row[]) => measureUsage([
    timed(parentRows, 'inclusive'), timed([reset, adjacent, later], 'exclusive'),
  ], { start: 130, end: 165 })[1];
  for (const input of [20, 30]) {
    const separatePoint = { id: id(4), from: 130, before: c(input, 0), sameGeneration: false };
    assert.equal(evaluate([reset, separatePoint]).observed?.total, 28);
  }
  assert.equal(evaluate([{ ...reset, after: c(20, 0) }]).observed?.total, 28);
  const conflict = evaluate([{ ...reset, after: c(30, 0) }]);
  assert.equal(conflict.observed?.total, 5);
  assert.deepEqual(conflict.originIds, [later.id]);
});

test('same-time endpoints at a reset are reconciled independently by verified generation', () => {
  const first = { ...interval(1, 110, 150, 100, 130), counterGeneration: id(901) };
  const later = { ...interval(2, 150, 195, 2, 13), counterGeneration: id(902) };
  const timed = scopedWindow(110, 195);
  const origin = timed([first, later], 'exclusive');
  const period = { start: 110, end: 195 };
  const reset = measureUsage([origin], period)[0];
  assert.equal(reset.total?.total, 41);
  assert.deepEqual(reset.originIds, [first.id, later.id]);
  const fault = { id: id(3), from: 150, before: c(131, 0), counterGeneration: first.counterGeneration };
  const corrupted = measureUsage([origin, timed([fault], 'inclusive')], period)[0];
  assert.equal(corrupted.observed?.total, 11);
  assert.deepEqual(corrupted.originIds, [later.id]);
  assert.equal(measureUsage([timed([first, { ...later, counterGeneration: first.counterGeneration }], 'exclusive')], period)[0].total, null);
});

test('start and end encodings of the same recorded point preserve its verified evidence', () => {
  const key = id(901);
  const disputed = { ...interval(1, 120, 155, 0, 35), counterGeneration: key };
  const independent = interval(2, 165, 175, 60, 70);
  const began = { id: id(3), from: 140, before: c(40, 0), counterGeneration: key };
  const ended = { id: id(3), to: 140, after: c(40, 0), counterGeneration: key };
  const timed = scopedWindow(110, 180);
  const period = { start: 120, end: 175 };
  for (const points of [[began], [ended], [began, ended], [ended, began]]) {
    const records = points.map(point => timed([point], 'inclusive'));
    const result = measureUsage([timed([disputed, independent], 'exclusive'), ...records], period)[0];
    assert.equal(result.observed?.total, 10);
    assert.deepEqual(result.originIds, [independent.id]);
  }
});

test('a shared untagged point does not merge distinct reset generations across records', () => {
  const first = { ...interval(1, 120, 145, 100, 120), counterGeneration: id(901) };
  const later = { ...interval(2, 145, 168, 2, 12), counterGeneration: id(902) };
  const independent = { ...interval(3, 170, 177, 33, 40), counterGeneration: id(903) };
  const atStart = { id: id(4), from: 145, before: { output: 0 } };
  const atEnd = { id: id(4), to: 145, after: { output: 0 } };
  const timed = cumulativeWindow(115, 180);
  const period = { start: 120, end: 180 };
  const evaluate = (second: Row) => measureUsage([timed([first, atStart]), timed([atEnd, second, independent])], period);
  const ambiguous = evaluate(later);
  assert.equal(ambiguous[0].observed?.total, 20);
  assert.deepEqual(ambiguous[0].originIds, [first.id]);
  assert.equal(ambiguous[1].observed?.total, 17);
  assert.deepEqual(ambiguous[1].originIds, [later.id, independent.id]);
  const conflict = evaluate({ ...later, counterGeneration: first.counterGeneration });
  assert.equal(conflict[0].observed, null);
  assert.equal(conflict[1].observed?.total, 7);
});

test('an unkeyed supplemental point is evidence and occupies no interval', () => {
  const row = interval(1, 110, 140, 0, 30);
  const point = { id: id(2), from: 125, before: c(15, 0) };
  const timed = cumulativeWindow(110, 140);
  const period = { start: 110, end: 140 };
  const verified = measureUsage([timed([row, point])], period)[0];
  assert.equal(verified.total?.total, 30);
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
  const timed = scopedWindow(100, 170);
  const period = { start: 110, end: 160 };
  for (const copies of [[partial], [partial, omitted], [omitted, partial]]) {
    const result = measureUsage([
      timed([scoped, only], 'exclusive'), ...copies.map(row => timed([row], 'inclusive')),
    ], period)[0];
    assert.equal(result.observed?.total, 10);
    assert.deepEqual(result.originIds, [only.id]);
  }
});

test('a boundary with two generations cannot be narrowed by a different record seeing one of them', () => {
  const first = { ...interval(1, 110, 130, 0, 20), counterGeneration: id(901) };
  const later = { ...interval(2, 130, 150, 0, 10), counterGeneration: id(902) };
  const point = { id: id(3), to: 130, after: { output: 0 } };
  const ambiguous = { id: id(4), from: 130, before: { input: 0 } };
  const timed = scopedWindow(100, 160);
  const period = { start: 110, end: 150 };
  const child = timed([first, point], 'exclusive');
  const evaluate = (rows: Row[]) => measureUsage([timed(rows, 'inclusive'), child], period)[1];
  assert.equal(evaluate([first, later, point, ambiguous]).observed?.total, 20);
  assert.equal(evaluate([first, point, ambiguous]).observed, null);
});

test('a dated counter reading can identify its generation independently of the missing side', () => {
  const key = id(901), observed = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const other = { ...interval(2, 145, 151, 0, 6), counterGeneration: id(902) };
  const timed = scopedWindow(100, 160);
  for (const side of ['start', 'end']) {
    const endpoint = (value: number | null, generation?: string | null) => ({ id: id(3), counterGeneration: generation,
      ...(side === 'start' ? { from: 120, before: c(value, 0), after: c(26, 0) }
        : { to: 120, after: c(value, 0), before: c(26, 0) }) });
    const evaluate = (...copies: Row[]) => measureUsage([timed([observed, other], 'exclusive'),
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
  const timed = scopedWindow(100, 150);
  const period = { start: 110, end: 140 };
  const evaluate = (row: Row) => measureUsage([timed([scoped], 'exclusive'), timed([row], 'inclusive')], period)[0];
  assert.equal(evaluate(malformed).observed, null);
  assert.equal(evaluate({ ...malformed, counterGeneration: id(902) }).observed?.total, 20);
});

test('a malformed generation cannot borrow the key of a verified copy', () => {
  const key = id(901);
  const candidate = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  const independent = interval(2, 150, 160, 40, 48);
  const sources = [
    { id: id(3), from: 120, before: c(10, 0), after: c(30, 0), sameGeneration: true, counterGeneration: key },
    { ...interval(4, 120, 145, 10, 30), counterGeneration: key },
  ];
  const timed = scopedWindow(100, 170);
  const period = { start: 110, end: 160 };
  for (const genuine of sources) {
    const evaluate = (counterGeneration: string | null | undefined) => measureUsage([
      timed([candidate, independent], 'exclusive'),
      timed([genuine], 'inclusive'),
      timed([{ ...genuine, before: c(25, 0), counterGeneration }], 'inclusive'),
    ], period)[0];
    const invalid = evaluate('malformed');
    assert.equal(invalid.observed?.total, 28);
    assert.deepEqual(invalid.originIds, [candidate.id, independent.id]);
    const omitted = evaluate(null);
    assert.equal(omitted.observed?.total, 8);
    assert.deepEqual(omitted.originIds, [independent.id]);
  }
});

test('a point inside the only verified local generation constrains the interval', () => {
  const verified = { ...interval(1, 110, 140, 0, 20), counterGeneration: id(901) };
  const point = { id: id(2), from: 125, before: c(25, 0) };
  const timed = cumulativeWindow(100, 150);
  const period = { start: 110, end: 140 };
  assert.equal(measureUsage([timed([verified, point])], period)[0].observed, null);
  const consistent = { ...point, before: c(15, 0) };
  assert.equal(measureUsage([timed([verified, consistent])], period)[0].total?.total, 20);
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
  assert.equal(measureUsage([timed([verified]), timed([distinct])], period)[0].total?.total, 20);
});

test('a point needs a measured counter to attest its generation at the original position', () => {
  const g = id(901), h = id(902);
  const range = { ...interval(1, 110, 140, 100, 130), counterGeneration: g };
  const tail = { ...interval(2, 145, 161, 0, 16), counterGeneration: id(903) };
  const timed = (rows: Row[], scope: Scope = 'exclusive') => cumulativeRun(100, 165, rows, { scope });
  const evaluate = (inside: Row[], others: Row[] = []) => {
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
      assert.equal(local.observed?.total, 46);
      assert.deepEqual(local.originIds, [range.id, tail.id]);
      assert.ok(local.reasons.includes('invalid_row'));
      assert.ok(!local.reasons.includes('discontinuity'));
      assert.ok(!local.reasons.includes('conflicting_id'));
      const unkeyed = { ...position, counterGeneration: undefined, [side]: { input: 115 } };
      for (const [inside, source] of [[unkeyed, empty], [empty, { ...unkeyed, counterGeneration: h }]]) {
        const shared = evaluate([inside], [source]);
        assert.equal(shared.observed?.total, 46);
        assert.deepEqual(shared.originIds, [range.id, tail.id]);
        assert.ok(shared.reasons.includes('conflicting_id'));
        assert.ok(!shared.reasons.includes('discontinuity'));
      }
    }
    for (const field of ['input', 'output', 'cachedInput', 'reasoning']) {
      const measured = evaluate([{ ...position, [side]: { [field]: 0 } }]);
      assert.equal(measured.observed?.total, 16);
      assert.deepEqual(measured.originIds, [tail.id]);
      assert.ok(measured.reasons.includes('discontinuity'));
    }
  }
});

test('a locally disproved interval cannot assign its generation to an internal point', () => {
  const key = id(901);
  const inconsistent = { ...interval(1, 120, 145, 25, 10), counterGeneration: key };
  const consistent = { ...inconsistent, after: c(30, 0) };
  const point = { id: id(2), from: 135, before: c(80, 0) };
  const target = { ...interval(3, 160, 175, 45, 55), counterGeneration: key };
  const independent = { ...interval(4, 178, 185, 0, 7), counterGeneration: id(902) };
  const timed = scopedWindow(110, 190);
  const period = { start: 115, end: 190 };
  const evaluate = (range: Row, observation: Row) => measureUsage([
    timed([range, observation], 'inclusive'), timed([target, independent], 'exclusive'),
  ], period)[1];
  const rejected = evaluate(inconsistent, point);
  assert.equal(rejected.observed?.total, 17);
  assert.deepEqual(rejected.originIds, [target.id, independent.id]);
  assert.equal(evaluate(inconsistent, { ...point, counterGeneration: key }).observed?.total, 7);
  assert.equal(evaluate(consistent, point).observed?.total, 17);
});

test('a disputed point cannot certify that a local contradiction belongs to another generation', () => {
  const point = { id: id(1), from: 130, before: c(50, 0) };
  const scoped = { ...interval(2, 110, 150, 0, 30), counterGeneration: id(903) };
  const later = { ...interval(3, 155, 165, 30, 39), counterGeneration: scoped.counterGeneration };
  const timed = scopedWindow(105, 170);
  const period = { start: 110, end: 165 };
  const first = { ...point, counterGeneration: id(901) };
  const second = { ...point, counterGeneration: id(902) };
  const evaluate = (witnesses: Row[]) => measureUsage([
    timed([scoped, point, later], 'exclusive'), ...witnesses.map(row => timed([row], 'inclusive')),
  ], period)[0];
  for (const copies of [[first, second], [second, first]]) {
    const observed = evaluate(copies);
    assert.equal(observed.observed?.total, 9);
    assert.deepEqual(observed.originIds, [later.id]);
    assert.ok(observed.reasons.includes('discontinuity'));
  }
  // Both matching copies certify the point in the claimant's own trial.
  assert.deepEqual(evaluate([first, first]).originIds, [later.id]);
  assert.deepEqual(evaluate([]).originIds, [later.id]);
});

test('a known interior contradiction also disproves local generation coverage', () => {
  const { key, range, interior: unknown, target, independent } = disputedGeneration();
  const conflicting = { id: id(2), from: 130, before: c(60, 0), counterGeneration: key };
  const timed = scopedWindow(110, 190);
  const period = { start: 115, end: 190 };
  const evaluate = (point: Row) => measureUsage([
    timed([range, conflicting, point], 'inclusive'), timed([target, independent], 'exclusive'),
  ], period)[1];
  const rejected = evaluate(unknown);
  assert.equal(rejected.observed?.total, 22);
  assert.deepEqual(rejected.originIds, [target.id, independent.id]);
  assert.equal(evaluate({ ...unknown, counterGeneration: key }).observed?.total, 7);
});

test('authoritative evidence from another record can disprove local generation coverage before inference', () => {
  const { key, range, interior: unknown, target, independent } = disputedGeneration();
  const conflicting = { id: id(2), from: 130, before: c(60, 0), counterGeneration: key };
  const timed = scopedWindow(110, 190);
  const period = { start: 115, end: 190 };
  const evaluate = (point: Row, testimony: Row[]) => measureUsage([
    timed([range, point], 'inclusive'), timed(testimony, 'inclusive'), timed([target, independent], 'exclusive'),
  ], period)[2];
  const rejected = evaluate(unknown, [conflicting]);
  assert.equal(rejected.observed?.total, 22);
  assert.deepEqual(rejected.originIds, [target.id, independent.id]);
  assert.equal(evaluate({ ...unknown, counterGeneration: key }, [conflicting]).observed?.total, 7);
  assert.equal(evaluate(unknown, []).observed?.total, 22);
});

test('exact endpoint evidence can disprove a range before an interior point borrows its generation', () => {
  const { key, range: disputed, interior, target, independent } = disputedGeneration();
  const bound = { id: id(2), from: 145, before: c(60, 0) };
  const timed = scopedWindow(110, 190);
  const period = { start: 115, end: 190 };
  const evaluate = (end: Row, point: Row) => measureUsage([
    timed([disputed, point], 'inclusive'), timed([disputed, end], 'inclusive'),
    timed([target, independent], 'exclusive'),
  ], period)[2];
  for (const witness of [bound, { ...bound, counterGeneration: key }]) {
    const result = evaluate(witness, interior);
    assert.equal(result.observed?.total, 22);
    assert.deepEqual(result.originIds, [target.id, independent.id]);
  }
  assert.equal(evaluate({ ...bound, before: c(45, 0) }, interior).observed?.total, 22);
  assert.equal(evaluate(bound, { ...interior, counterGeneration: key }).observed?.total, 7);
});

test('an inadmissible reset marker cannot hide an established boundary contradiction', () => {
  const left = { ...interval(1, 110, 130, 10, 12), before: c(10, 0, 8), after: c(12, 0, null) };
  const right = { ...interval(2, 130, 150, 12, 16), before: c(12, 0, null), after: c(16, 0, 5) };
  const outside = { ...interval(3, 90, 130, 0, 12, false), after: c(12, 0, null) };
  const malformed = { ...outside, id: 'invalid' };
  const timed = cumulativeWindow(100, 165);
  const period = { start: 130, end: 150 };
  for (const rows of [[left, right], [outside, left, right], [malformed, left, right]]) {
    const result = measureUsage([timed(rows)], period)[0];
    assert.equal(result.total, null);
    assert.deepEqual(result.originIds, []);
  }
  const ambiguous = { ...interval(4, 100, 130, 0, 12, false), after: c(12, 0, 2) };
  const partitioned = measureUsage([timed([ambiguous, left, right])], period)[0];
  assert.equal(partitioned.observed?.total, 4);
  assert.deepEqual(partitioned.originIds, [right.id]);
});

test('a verified reset separates a local unlabelled endpoint before generation inference', () => {
  const key = id(901), old = { ...interval(1, 110, 130, 0, 20), counterGeneration: key };
  const reset = interval(2, 128, 130, 12, 0, false), next = interval(3, 130, 150, 0, 10);
  const tail = { ...interval(4, 166, 172, 0, 6), counterGeneration: id(902) };
  const timed = cumulativeWindow(110, 175);
  const view = (marker: Row[], later: Row = next, other: Row[] = []) => measureUsage([timed([old, ...marker, later]), timed([tail, ...other])],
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
  const timed = scopedWindow(100, 170);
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
        [after ? 'after' : 'before']: { output: 0 } }], after ? 9 : 15]] satisfies [Row[], number][]) {
      const records = [old, reset, current, point, tail];
      for (const order of [records, records.toReversed()]) {
        const prepared = prepareUsage([timed(order, 'exclusive'), timed(witnesses, 'inclusive')]);
        const daily = prepared.measure({ start: 100, end: 170 })[0];
        assert.deepEqual(prepared.measure(null, [170, 170])[0], daily);
        assert.equal(daily.observed?.total, expected);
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
  const timed = (rows: Row[], scope: Scope | undefined, started = 105, ended = 160) => cumulativeRun(started, ended, rows, { scope });
  const exclusive = timed([prior, reset, later, inside, tail], 'exclusive');
  const view = (witness: UsageRun, expected: string[]) => {
    for (const records of [[exclusive, witness], [witness, exclusive]]) {
      const prepared = prepareUsage(records), index = records.indexOf(exclusive);
      const daily = prepared.measure({ start: 131, end: 160 })[index];
      assert.deepEqual(prepared.measure(null, records.map(() => 160))[index].originIds, daily.originIds);
      assert.deepEqual(daily.originIds, expected);
    }
  };
  for (const [clock, counts, other, at] of [['from', 'before', 'to', 120], ['to', 'after', 'from', 130]] as const) {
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
  const timed = cumulativeWindow(110, 150);
  const period = { start: 110, end: 150 };
  for (const rows of [[{ ...left, counterGeneration: key }, right], [left, { ...right, counterGeneration: key }]]) {
    assert.equal(measureUsage([timed(rows)], period)[0].total, null);
    const feasible = { ...rows[1], after: c(16, 0, 9) };
    assert.equal(measureUsage([timed([rows[0], feasible])], period)[0].total?.total, 6);
  }
});

test('a verified point checks the unlabelled local interval containing it', () => {
  const intervalUnderTest = interval(1, 110, 140, 0, 20);
  const point = { id: id(2), from: 125, before: c(25, 0), counterGeneration: id(901) };
  const timed = cumulativeWindow(100, 145);
  const period = { start: 110, end: 140 };
  assert.equal(measureUsage([timed([intervalUnderTest, point])], period)[0].total, null);
  const coherent = { ...point, before: c(15, 0) };
  assert.equal(measureUsage([timed([intervalUnderTest, coherent])], period)[0].total?.total, 20);
});

test('a disputed coordinate cannot attest a remote generation across a gap', () => {
  const key = id(901), second = id(902);
  const source = { ...interval(1, 110, 130, 100, 105), counterGeneration: key };
  const later = { ...interval(2, 140, 151, 20, 31), counterGeneration: key };
  const independent = { ...interval(3, 160, 168, 0, 8), counterGeneration: id(903) };
  const timed = scopedWindow(105, 170);
  for (const side of ['from', 'to'] as const) {
    const disputed = { id: source.id, before: c(100, 0), after: c(105, 0), counterGeneration: second };
    const evaluate = (at: number, first: boolean) => {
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

test('interior generation witnesses distinguish adjacent epochs and reject a mixed interval', () => {
  const left = { ...interval(1, 116, 136, 1, 26), before: c(1, 0, 0), after: c(26, 0, null) };
  const right = { ...interval(2, 136, 156, 26, 46), before: c(26, 0, null), after: c(46, 0, 5) };
  const point = (n: number, at: number, value: number | null, cached: number | null, generation: number) =>
    ({ id: id(n), from: at, before: c(value, 0, cached), counterGeneration: id(generation) });
  const a = point(3, 128, 15, 10, 901), b = point(4, 148, 35, 4, 902);
  const independent = { ...interval(5, 160, 167, 0, 7), counterGeneration: id(903) };
  const timed = (rows: Row[], scope: Scope = 'exclusive') => cumulativeRun(100, 170, rows, { scope });
  const period = { start: 116, end: 168 };
  const evaluate = (rows: Row[], other: Row[] = []) => measureUsage([timed(rows), timed(other, 'inclusive')], period)[0];
  for (const rows of [[left, a, right, b], [b, right, a, left]]) {
    const separate = evaluate([...rows, independent]);
    assert.equal(separate.observed?.total, 52);
    assert.deepEqual(separate.originIds.sort(), [left.id, right.id, independent.id]);
    const same = evaluate([...rows.filter(row => row !== b), { ...b, counterGeneration: a.counterGeneration }, independent]);
    assert.equal(same.observed?.total, 7);
    assert.deepEqual(same.originIds, [independent.id]);
  }
  const range = interval(6, 116, 156, 1, 43);
  const tail = { ...interval(7, 160, 166, 0, 6), counterGeneration: independent.counterGeneration };
  const first = point(3, 128, 15, 0, 901), next = point(4, 148, 35, 0, 902);
  const mixed = evaluate([range, first, next, tail]);
  assert.equal(mixed.observed?.total, 6);
  assert.deepEqual(mixed.originIds, [tail.id]);
  for (const control of [
    evaluate([range, first, { ...next, counterGeneration: first.counterGeneration }, tail]),
    evaluate([range, first, tail], [next]),
    evaluate([range, first, { ...next, from: 157 }, tail]),
  ]) assert.equal(control.observed?.total, 48);
});

test('an interior witness cannot establish a generation across a gap between unkeyed intervals', () => {
  const key = id(901), left = interval(1, 10, 20, 0, 20), right = interval(2, 30, 40, 15, 25);
  const point = (n: number, from: number, input: number | null, counterGeneration = key) => ({ id: id(n), from, before: c(input, 0), counterGeneration });
  const a = point(3, 15, 10), b = point(4, 35, 20);
  const tail = interval(5, 51, 57, 0, 6), reset = interval(6, 23, 26, 22, 5, false);
  const local = (rows: Row[]) => run(rows, { mode: 'cumulative' });
  const view = (...owners: Row[][]) => measureUsage([...owners.map(local), local([tail])], { start: 30, end: 60 })
    .slice(-2).map(row => row.originIds);
  const accepted = [[right.id], [tail.id]], refuted = [[], [tail.id]];
  for (const extra of [[], [reset], [{ ...reset, id: 'invalid' }]]) {
    assert.deepEqual(view([left, a, right, b, ...extra]), accepted);
  }
  assert.deepEqual(view([left, a], [right, b]), accepted);
  assert.deepEqual(view([left, a, right, { ...b, counterGeneration: id(902) }]), accepted);
  const tagged = (row: Row) => ({ ...row, counterGeneration: key });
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
  const timed = cumulativeWindow(100, 175);
  const tail = { ...interval(8, 160, 166, 0, 6), counterGeneration: id(903) };
  for (const field of ['input', 'output', 'cachedInput', 'reasoning']) {
    const counts = (at: number, value: number | null) => {
      if (field === 'input') return c(value, 0);
      if (field === 'output') return c(0, value);
      return field === 'cachedInput' ? c(5 * at, 0, value) : c(0, 5 * at, 0, value);
    };
    const first = { ...interval(1, 110, 120, 0, 10), before: counts(110, 0), after: counts(120, 10) };
    const later = { ...interval(2, 130, 140, 20, 30), before: counts(130, 20), after: counts(140, 30) };
    const point = (n: number, from: number, value: number | null, counterGeneration = key) => ({ id: id(n), from, before: counts(from, value), counterGeneration });
    const a = point(3, 115, 5), b = point(4, 135, 25);
    const gap = point(5, 125, 25);
    const firstOnly = [[first.id], [tail.id]], both = [[first.id, later.id], [tail.id]];
    const view = (rows: Row[], elsewhere: Row[] = []) => {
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
  const timed = (rows: Row[], scope: Scope | undefined, started = 100) => cumulativeRun(started, 175, rows, { scope });
  const view = (shared: Row, before: Row, after: Row, { parent = shared, extra = [], start = 100 }:
    { parent?: Row; extra?: Row[]; start?: number } = {}) =>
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
  const timed = scopedWindow(100, 175);
  for (const tagged of [true, false]) {
    const first = { ...interval(2, 105, 120, 20, 40), counterGeneration: tagged ? id(901) : undefined };
    const later = { ...interval(3, 130, 150, 25, 45), counterGeneration: tagged ? id(902) : undefined };
    const all = [first.id, later.id, tail.id];
    const view = (parent: Row, child: Row, left = first, right = later, extra: Row[] = []) => {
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

test('only eligible reset copies determine coordinates and each side qualifies its own readings', () => {
  const reset = { ...interval(1, 120, 130, 48, 25, false), before: c(48, 0, 8), after: c(25, 0, 4) };
  const first = { ...interval(2, 110, 120, 22, 48), before: c(22, 0, 4), after: c(48, 0, 8), counterGeneration: id(901) };
  const next = { ...interval(3, 130, 150, 25, 49), before: c(25, 0, 4), after: c(49, 0, 8), counterGeneration: id(902) };
  const tail = { ...interval(4, 160, 166, 0, 6), counterGeneration: id(903) };
  const timed = (rows: Row[], scope: Scope | undefined, started = 100, source: Source | 'unapproved' = 'codex-counter') =>
    ({ ...run(rows, { mode: 'cumulative', scope, source }), started, ended: 175 });
  const all = [first.id, next.id, tail.id];
  const view = (parent: Row | null, child: Row, extra: UsageRun[] = [], reverse = false) => {
    const records = [...(parent ? [timed([parent], 'inclusive')] : []), ...extra];
    if (reverse) records.reverse();
    const prepared = prepareUsage([...records, timed([child, first, next, tail], 'exclusive')]);
    const report = prepared.measure({ start: 105, end: 170 }).at(-1);
    assert.ok(report);
    assert.deepEqual(prepared.measure(null, Array<number>(records.length + 1).fill(170)).at(-1)?.originIds, report.originIds);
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
