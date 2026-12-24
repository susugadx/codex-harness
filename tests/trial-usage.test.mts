import test from 'node:test';
import assert from 'node:assert/strict';
import { observeTeam } from '../scripts/lib/team-observation.mjs';

const targetId = 'a'.repeat(64);
const header = { schemaVersion: 1 as const, scopeId: 'b'.repeat(64), inventoryComplete: true, period: { start: 0, end: 30 } };
const events = (rows: ReturnType<typeof event>[]) =>
  ({ source: 'approved-record', scope: 'exclusive', mode: 'events', complete: true, rows } as const);
const event = (id: string, at: number, input: number | null) => ({ id: id.repeat(64), at, counts: { input, output: 0 } });

type Events = ReturnType<typeof events>;
type TrialUsage = Events | { mode: 'cumulative'; rows: { id: string; sameGeneration: boolean }[];
  source: 'approved-record'; scope: 'exclusive'; complete: true } | null;
interface External {
  id: string; role: 'ci'; targetId: string; state: 'completed'; started: number; ended: number;
  usage: Events & { completeThrough?: number }; model?: null;
}
function record(workId: string, acceptedAt: number, usage: TrialUsage) {
  const measurement: { inventoryComplete: boolean; acceptedAt: number; acceptedTarget: string;
    attempts: { id: string; usage: TrialUsage }[]; external?: External[] } = {
    inventoryComplete: true, acceptedAt, acceptedTarget: targetId, attempts: [{ id: 'same', usage }],
  };
  return {
    project: 'c'.repeat(64),
    work: { workId, start: 0, attempts: [
      { id: 'same', role: 'parent', state: 'completed', started: 0, ended: 5, targetId },
    ] },
    measurement,
  };
}

test('別仕事の同名試行を再投入しても受入時刻と期間の利用量を取り違えない', () => {
  const early = record('early', 10, events([event('1', 1, 3)]));
  const late = record('late', 20, events([event('2', 1, 7)]));
  for (const [job, id, input] of [[early, '3', 11], [late, '4', 13]] as const) {
    job.measurement.external = [{ id: 'extra', role: 'ci', targetId, state: 'completed',
      started: 5, ended: 25, usage: events([event(id, 10, input)]) }];
  }
  const report = observeTeam({ ...header, records: [early, late] });
  assert.deepEqual(observeTeam({ ...header, records: [late, early, structuredClone(late)] }), report);
  assert.deepEqual(report.works.map(w => [w.acceptedAt, w.usage.total?.total, w.acceptedLifetimeUsage?.total?.total])
    .sort(([a], [b]) => { assert.ok(a != null && b != null); return a - b; }), [[10, 14, 3], [20, 20, 20]]);
  assert.equal(report.usage.total?.total, 34);
});

test('空の瞬時CIで取得上限が終了と同じ場合やモデル欄が明示された場合は非AIと断定しない', () => {
  const job = record('instant', 10, events([]));
  const trial = { id: 'ci', role: 'ci', targetId, state: 'completed', started: 8, ended: 8 } as const;
  for (const [completeThrough, fields, expected] of [[8, {}, false], [9, {}, true], [9, { model: null }, false]] as const) {
    job.measurement.external = [{ ...trial, ...fields, usage: { ...events([]), completeThrough } }];
    const { usage } = observeTeam({ ...header, records: [job] });
    assert.equal(Object.hasOwn(usage.byModel, 'non-ai-ci'), expected, JSON.stringify([completeThrough, fields]));
  }
});

test('明細で確認済みゼロ・欠測・部分実測・合計の桁あふれを区別する', () => {
  const cases: [string, TrialUsage, number | null, number | null][] = [
    ['empty', events([]), 0, 0],
    ['missing', null, null, null],
    ['partial', events([event('1', 1, 2), event('2', 2, null)]), 2, null],
    ['overflow', events([event('3', 1, Number.MAX_SAFE_INTEGER), event('4', 2, 1)]), null, null],
    ['undated', { ...events([]), rows: [{ id: '5'.repeat(64), sameGeneration: true }], mode: 'cumulative' }, null, null],
  ];
  for (const [name, usage, observed, total] of cases) {
    const { works } = observeTeam({ ...header, records: [record(name, 10, usage)] });
    const row = works[0].trials[0].usage;
    assert.equal(row.observed && row.observed.total, observed, name);
    assert.equal(row.total && row.total.total, total, name);
  }
});
