import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { reusablePhases, runSpacePhase, type PhaseEvidence, type PhasePlan } from '../scripts/lib/space-phases.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { fields, GiB, setup } from './helpers/space.mts';

function fixture(t: TestContext) {
  const { options, volume, job } = setup(t);
  const task = job('Sample');
  const memory = { availableBytes: 6 * GiB, committedBytes: 9 * GiB, commitLimitBytes: 16 * GiB,
    pageFileBytes: 4 * GiB, pageFileUsedBytes: GiB };
  options.measure = () => ({ volume, freeBytes: 60 * GiB, memory });
  const plan: PhasePlan = { ...task.key, drive: 'C', system: 'windows', bytes: GiB, memoryBytes: 4 * GiB };
  return { options, task, plan, memory, job };
}

const passed = (generation: string) => ({ generation, stopped: true, success: true });
const forbidden = () => assert.fail('保留中に起動した');

test('一括では物理余力が残らず、工程別なら毎回別世代で停止・解放して次に進める', async t => {
  const { options, task, plan } = fixture(t);
  const held = await runSpacePhase(options, task.dir, { ...plan, memoryBytes: 6 * GiB }, forbidden);
  assert.ok(held.state === 'held' && held.at === 'start');
  assert.equal(held.report.reason, 'physical-memory');
  assert.equal(held.report.memory?.reservedBytes, 0);
  assert.deepEqual(task.status().reservations, []);
  task.complete();
  const generations = new Set<string>();
  for (const amount of [4, 3, 2]) {
    const memoryBytes = amount * GiB;
    const run = await runSpacePhase(options, task.dir, { ...plan, memoryBytes }, generation => {
      const active = task.status().reservations.filter(row => row.active);
      assert.equal(active.length, 1);
      assert.equal(active[0].generation, generation);
      assert.equal(active[0].memoryBytes, memoryBytes);
      assert.equal(fields(active[0].before).allowed, true);
      generations.add(generation);
      return passed(generation);
    });
    assert.ok(run.state === 'released' && run.success);
    assert.equal(run.after.memory?.reservedBytes, 0);
    assert.ok(task.status().reservations.every(row => !row.active));
  }
  assert.equal(generations.size, 3);
});

test('他の予約と競合すると待機し、解放後も前工程の観測値で次を開始しない', async t => {
  const { options, task, plan, job, memory } = fixture(t);
  const other = job('Other');
  const lease = other.started(GiB, { memoryBytes: 2 * GiB });
  const held = await runSpacePhase(options, task.dir, plan, forbidden);
  assert.ok(held.state === 'held' && held.at === 'start');
  assert.equal(held.report.memory?.reservedBytes, 2 * GiB);
  assert.equal(held.report.reason, 'physical-memory');
  other.end(lease.generation);
  const run = await runSpacePhase(options, task.dir, plan, passed);
  assert.ok(run.state === 'released' && run.success);
  memory.committedBytes = 13 * GiB;
  const next = await runSpacePhase(options, task.dir, { ...plan, memoryBytes: 3 * GiB }, forbidden);
  assert.ok(next.state === 'held' && next.at === 'start');
  assert.equal(next.report.reason, 'commit-limit');
});

test('直前に悪化したときは同一世代を維持し、手動で再照合できる', async t => {
  const { options, task, plan, memory } = fixture(t);
  const measure = options.measure;
  let count = 0;
  options.measure = () => ({ ...measure(), memory: ++count === 2 ? null : memory });
  const held = await runSpacePhase(options, task.dir, plan, forbidden);
  assert.ok(held.state === 'held' && held.at === 'before');
  assert.equal(held.report.reason, 'memory-unknown');
  assert.equal(task.status().reservations[0].active, true);
  await assert.rejects(runSpacePhase(options, task.dir, plan, forbidden), /space check failed/);
  const lease = { drive: plan.drive, generation: held.generation };
  assert.equal(task.measure('resume', lease).generation, held.generation);
  assert.ok(task.measure('before', lease).allowed);
  assert.ok(task.end(held.generation).released);
});

test('実行中は別の親の判定を妨げず、同じ試行を重ねない。停止確認済みの失敗は解放する', async t => {
  const { options, task, plan, job } = fixture(t);
  const other = job('Other');
  const run = await runSpacePhase(options, task.dir, plan, async generation => {
    await assert.rejects(runSpacePhase(options, task.dir, plan, forbidden), /space check failed/);
    const held = other.start(GiB, { memoryBytes: 2 * GiB });
    assert.equal(held.reason, 'physical-memory');
    const lease = other.started(GiB, { memoryBytes: GiB });
    other.end(lease.generation);
    return { generation, stopped: true, success: false };
  });
  assert.ok(run.state === 'released' && !run.success);
  assert.equal(task.status().reservations[0].active, false);
});

test('停止未確認・別世代の応答・応答断では解放も再送もしない', async t => {
  const { options, task, plan } = fixture(t);
  for (const execute of [
    (generation: string) => ({ ...passed(generation), stopped: false }),
    (generation: string) => passed((generation[0] === 'a' ? 'b' : 'a') + generation.slice(1)),
  ]) {
    const run = await runSpacePhase(options, task.dir, plan, execute);
    assert.equal(run.state, 'unconfirmed');
    assert.ok(run.generation);
    assert.equal(task.status().reservations.find(r => r.generation === run.generation)?.active, true);
    await assert.rejects(runSpacePhase(options, task.dir, plan, forbidden), /space check failed/);
    task.end(run.generation);
  }
  let calls = 0;
  await assert.rejects(runSpacePhase(options, task.dir, plan, async () => {
    calls++;
    throw new Error('interrupted');
  }), /interrupted/);
  assert.equal(calls, 1);
  assert.equal(task.status().reservations.at(-1)?.active, true);
});

test('終了時にボリュームを確認できなければ成功を返さず、別の台帳では解放できない', async t => {
  const { options, task, plan, job } = fixture(t);
  const other = job(plan.workId, 'DifferentLedger');
  const measure = options.measure;
  let missing = false;
  options.measure = () => {
    if (missing) throw new Error('missing');
    return measure();
  };
  await assert.rejects(runSpacePhase(options, task.dir, plan, generation => {
    assert.throws(() => other.requestEnd(generation));
    missing = true;
    return passed(generation);
  }), /space check failed/);
  options.measure = measure;
  const [row] = task.status().reservations;
  assert.ok(row.active);
  assert.ok(task.end(row.generation).released);
});

test('WSL 観測を開始・直前・解放ごとに取り直す', async t => {
  const { options, task, plan } = fixture(t);
  let count = 0;
  const observeGuest = () => ({ freeBytes: (30 - ++count) * GiB, observed: Date.now() });
  const run = await runSpacePhase(options, task.dir, { ...plan, system: 'wsl', observeGuest }, passed);
  assert.ok(run.state === 'released' && run.success);
  const [row] = task.status().reservations;
  assert.deepEqual([row.start, row.before, row.after].map(r => fields(fields(r).wsl).freeBytes),
    [29 * GiB, 28 * GiB, 27 * GiB]);
});

function phase(id: string, source?: PhaseEvidence) {
  const current: PhaseEvidence = {
    id, generation: sha256(id), targetId: sha256('tree'), inputs: sha256('input'),
    dependencies: sha256('packages'), environment: sha256('runner'),
    artifacts: sha256(id + '-output'), evidence: sha256(id + '-report'),
    predecessors: source ? [{ id: source.id, artifacts: source.artifacts }] : [],
  };
  return { current, saved: { ...current, state: 'released', success: true } };
}

test('再開は同じ条件と原本を確認した成功分だけ。全再検証を優先する', () => {
  const { current, saved } = phase('build');
  assert.deepEqual(reusablePhases([{ current, saved }], false), ['build']);
  assert.deepEqual(reusablePhases([{ current, saved }], true), []);
  for (const previous of [undefined, null, { ...saved, success: false }, { ...saved, success: 'true' },
    { ...saved, state: 'unconfirmed' }, { ...saved, id: 'other' }, { ...saved, predecessors: undefined }])
    assert.deepEqual(reusablePhases([{ current, saved: previous }], false), []);
  for (const key of ['generation', 'targetId', 'inputs', 'dependencies', 'environment', 'artifacts', 'evidence']) {
    const changed = { ...current, [key]: sha256('changed') };
    assert.deepEqual(reusablePhases([{ current: changed, saved }], false), [], key);
    assert.deepEqual(reusablePhases([{ current, saved: { ...saved, [key]: undefined } }], false), [], key);
    const unknown = { ...current, [key]: '' };
    assert.deepEqual(reusablePhases([{ current: unknown, saved: { ...saved, [key]: '' } }], false), [], key);
  }
});

test('依存先へ失効を伝え、独立した成功だけを残す。依存の削除や参照先の食い違いも検出する', () => {
  const build = phase('build'), db = phase('db', build.current), suite = phase('suite', db.current);
  const lint = phase('lint');
  assert.deepEqual(reusablePhases([build, db, suite, lint], false), ['build', 'db', 'suite', 'lint']);
  const lost = { ...build, current: { ...build.current, evidence: sha256('other') } };
  assert.deepEqual(reusablePhases([lost, db, suite, lint], false), ['lint']);
  assert.deepEqual(reusablePhases([db, suite, lint], false), ['lint']);
  assert.deepEqual(reusablePhases([db, build, suite, lint], false), ['build', 'lint']);
  const detached = { ...db, current: { ...db.current, predecessors: [] } };
  assert.deepEqual(reusablePhases([build, detached, suite, lint], false), ['build', 'lint']);
  const mismatch = phase('db', { ...build.current, artifacts: sha256('wrong') });
  assert.deepEqual(reusablePhases([build, mismatch, suite, lint], false), ['build', 'lint']);
  assert.throws(() => reusablePhases([build, build], false));
});

test('異なる工程に同じ世代があれば、順序にかかわらず両方とそれぞれの依存先を再検査する', () => {
  const build = phase('build'), db = phase('db');
  const suite = phase('suite', build.current), query = phase('query', db.current);
  const generation = build.current.generation;
  const current = { ...db.current, generation }, saved = { ...db.saved, generation };
  for (const conflict of [{ current, saved }, { current, saved: db.saved }, { current: db.current, saved }]) {
    assert.deepEqual(reusablePhases([build, suite, conflict, query, phase('lint')], false), ['lint']);
    assert.deepEqual(reusablePhases([conflict, query, build, suite, phase('lint')], false), ['lint']);
  }
});
