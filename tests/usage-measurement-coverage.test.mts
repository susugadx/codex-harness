import type { UsageRun } from '../scripts/lib/usage-measurement.mjs';
import type { Row, Source } from './helpers/usage-measurement-fixture.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measureUsage, prepareUsage } from '../scripts/lib/usage-measurement.mjs';
import { id, c, event, interval, run, cumulativeWindow, cumulative } from './helpers/usage-measurement-fixture.mts';

test('nonexclusive, incomplete, missing counts and open lifetime cannot be confirmed', () => {
  const missing = event(2, 10, 2, 3); missing.counts.output = null; missing.counts.cachedInput = null;
  const results = measureUsage([run([event(1, 10, 1, 1)], { scope: 'inclusive' }), run([missing]), run([], { complete: false }), { ...run([]), ended: null }], null);
  assert.equal(results[0].observed, null); assert.ok(results[0].reasons.includes('non_exclusive'));
  assert.equal(results[1].observed, null); assert.equal(results[1].total, null); assert.ok(results[1].reasons.includes('missing_counts'));
  assert.ok(results[2].reasons.includes('incomplete')); assert.ok(results[3].reasons.includes('open_run'));
});

test('invalid origin, zero interval and out-of-run rows fail closed without echoing values', () => {
  const bad = event(1, 10, 1, 2); bad.id = 'private-value';
  const [a, b, d] = measureUsage([run([bad]), run([interval(2, 10, 10, 0, 1)], { mode: 'cumulative' }), run([event(3, 100, 1, 2)])], null);
  assert.ok(a.reasons.includes('invalid_row')); assert.ok(b.reasons.includes('invalid_row')); assert.ok(d.reasons.includes('outside_run'));
  assert.ok(!JSON.stringify(a).includes('private-value'));
});

test('run and coverage violations reject only identifiable event rows', () => {
  const same = event(1, 150, 4, 1);
  const first = { ...run([event(2, 120, 4, 1), same], { completeThrough: 150 }), started: 100, ended: 160 };
  const second = { ...run([event(3, 120, 5, 2), same], { completeThrough: 140 }), started: 100, ended: 160 };
  const [a, b] = measureUsage([first, second], null);
  assert.equal(a.observed?.total, 5); assert.equal(b.observed?.total, 7);
  for (const r of [a, b]) { assert.equal(r.total, null); assert.ok(r.reasons.includes('outside_coverage')); assert.ok(r.reasons.includes('conflicting_id')); }
  for (const ended of [140, 150]) {
    const [r] = measureUsage([{ ...first, ended, usage: { ...first.usage, completeThrough: undefined } }], null);
    assert.equal(r.observed?.total, 5); assert.equal(r.total, null); assert.ok(r.reasons.includes('outside_run'));
  }
  const beforeStart = { ...run([event(4, 90, 3, 1), event(5, 120, 5, 2)]), started: 100, ended: 160 };
  const [before] = measureUsage([beforeStart], null);
  assert.equal(before.observed?.total, 7); assert.ok(before.reasons.includes('outside_run'));
  const [onlyBad] = measureUsage([{ ...run([same]), started: 100, ended: 150 }], null);
  assert.equal(onlyBad.observed, null);
});

test('row-local cumulative window violations retain independent measurements', () => {
  const trial = { ...run([interval(1, 100, 110, 0, 5), interval(2, 150, 170, 5, 10)], { mode: 'cumulative', complete: false }), started: 100, ended: 160 };
  const [r] = measureUsage([trial], null);
  assert.equal(r.observed?.total, 5); assert.equal(r.total, null); assert.ok(r.reasons.includes('outside_run'));
  const malformed = { ...event(3, 125, 4, 1), counts: c(4, 1, 5) };
  const [raw] = measureUsage([run([event(4, 10, 6, 2), malformed])], null);
  assert.equal(raw.observed?.total, 8); assert.ok(raw.reasons.includes('invalid_row')); assert.equal(raw.total, null);
  const [nonexclusive] = measureUsage([run([event(5, 10, 6, 2), malformed], { scope: 'inclusive' })], null);
  assert.equal(nonexclusive.observed, null);
  const [overflow] = measureUsage([run([event(6, 10, Number.MAX_SAFE_INTEGER, 0), event(7, 11, 1, 0)])], null);
  assert.equal(overflow.observed, null); assert.ok(overflow.reasons.includes('overflow'));
});

test('missing required counters do not erase independently observed rows', () => {
  const missing = event(1, 20, 4, 2); missing.counts.output = null;
  const [eventResult] = measureUsage([run([event(2, 10, 6, 2), missing])], null);
  assert.equal(eventResult.observed?.total, 8); assert.equal(eventResult.total, null); assert.ok(eventResult.reasons.includes('missing_counts'));
  const partial = interval(3, 10, 20, 3, 7); partial.after.output = null;
  const [cumulative] = measureUsage([run([interval(4, 0, 10, 0, 3), partial], { mode: 'cumulative' })], { start: 0, end: 20 });
  assert.equal(cumulative.observed?.total, 3); assert.equal(cumulative.total, null); assert.ok(cumulative.reasons.includes('missing_counts'));
});

test('a malformed point cannot reserve interval coverage or supply a counter reading', () => {
  const key = id(901);
  const whole = { ...interval(1, 110, 140, 0, 20), counterGeneration: key };
  for (const [at, value, otherAt, otherValue] of [
    ['from', 'before', 'to', 'after'], ['to', 'after', 'from', 'before'],
  ]) {
    const start = at === 'from' ? 100 : 144;
    const separate = { ...interval(3, start, start + 6, 0, 6), counterGeneration: id(902) };
    const timed = (rows: Row[], source: Source | 'untrusted' = 'codex-counter') => ({ ...run(rows, { mode: 'cumulative', source }), started: 100, ended: 150 });
    const view = (row: Row, others: UsageRun[] = []) => {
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
      { ...point, [value]: { ...c(25, 0), output: 'malformed' } },
      { ...point, sameGeneration: 'malformed', [otherAt]: null, [otherValue]: { input: null } },
    ]) {
      const row = view(malformed);
      assert.equal(row.total, null);
      assert.equal(row.observed?.total, 26);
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
      assert.equal(row.observed?.total, 6);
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
    assert.equal(view({ ...impossible, counterGeneration: id(903) }).observed?.total, 26);
    assert.equal(view({ ...impossible, counterGeneration: 'malformed' }).observed?.total, 26);
    const consistent = { ...point, [value]: c(10, 0) };
    assert.equal(view(consistent, [timed([{ ...point, id: id(4) }], 'untrusted')]).observed?.total, 26);
    assert.equal(view({ ...impossible, [at]: 145 }).observed?.total, 26);
    assert.equal(view(consistent, [timed([{ ...impossible, id: id(4) }])]).observed?.total, 26);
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
  const timed = cumulativeWindow(110, 140);
  const evaluate = (rows: Row[]) => measureUsage([timed(rows)], null)[0];
  for (const partial of [interval(2, 115, 135, 1, 7), interval(2, 115, null, 1, 7),
    interval(2, null, 135, 1, 7), interval(2, null, null, 1, 7)]) {
    const malformed = { ...partial, counterGeneration: 'invalid' };
    const measured = evaluate([good, malformed]);
    assert.deepEqual(measured.originIds, [good.id]);
    assert.equal(measured.observed?.total, 20);
    assert.ok(measured.reasons.includes('invalid_row'));
    assert.ok(!measured.reasons.includes('overlap'));
    const original = evaluate([good, { ...malformed, id: good.id }]);
    assert.equal(original.observed, null);
    assert.ok(original.reasons.includes('conflicting_id'));
    assert.equal(evaluate([good, { ...partial, counterGeneration: id(901) }]).observed, null);
    assert.equal(evaluate([good, partial]).observed, null);
  }
});

test('cumulative rows without an observation report an error without claiming coverage', () => {
  const known = interval(1, 10, 20, 0, 6);
  const trial = run([], { mode: 'cumulative' });
  const view = (rows: readonly unknown[]) => prepareUsage([{ ...trial, usage: { ...trial.usage, rows } }]).measureWithEvidence({ start: 10, end: 20 });
  for (const empty of [null, false, 0, '', {}, [], { id: id(2) },
    { id: id(2), from: null, to: null, before: { input: null }, after: {}, counterGeneration: id(901) }]) {
    for (const records of [[empty, known], [known, empty]]) {
      const { rows: [r], positiveRunIndices } = view(records);
      assert.equal(r.observed?.total, 6);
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
  assert.equal(r.observed?.total, 3); assert.equal(r.total, null);
  for (const code of ['overlap', 'reset', 'boundary'] as const) assert.ok(r.reasons.includes(code), code);
  assert.ok(r.reasons.includes('discontinuity'));
  const preceding = interval(8, 12, 20, 0, 1);
  const [contradiction] = measureUsage([run([normal, reset, mismatch, preceding],
    { mode: 'cumulative', complete: false })], { start: 0, end: 30 });
  assert.equal(contradiction.observed?.total, 3);
  for (const code of ['overlap', 'discontinuity', 'reset', 'boundary'] as const) assert.ok(contradiction.reasons.includes(code), code);
  const missing = interval(4, 20, 40, 1, 3); missing.after.output = null;
  const [m] = measureUsage([run([normal, missing, interval(5, 25, 35, 1, 2)], { mode: 'cumulative', complete: false })], { start: 0, end: 30 });
  for (const code of ['overlap', 'boundary', 'missing_counts'] as const) assert.ok(m.reasons.includes(code), code);
  const sameIdA = interval(6, 20, 40, 0, 4);
  const sameIdB = interval(6, 20, 40, 4, 0, false);
  const [conflict] = measureUsage([run([normal, sameIdA, sameIdB], { mode: 'cumulative', complete: false })], { start: 0, end: 50 });
  assert.equal(conflict.observed?.total, 3);
  for (const code of ['overlap', 'conflicting_id', 'reset'] as const) assert.ok(conflict.reasons.includes(code), code);
  const e = event(7, 20, 1, 1), em = { ...e, counts: c(1, null) };
  const [v] = measureUsage([run([event(8, 10, 3, 1), e, em])], null);
  assert.equal(v.observed?.total, 4); assert.ok(v.reasons.includes('conflicting_id')); assert.ok(v.reasons.includes('missing_counts'));
});
