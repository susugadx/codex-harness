import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { recoverCheckPhase, reusableCheckPhases, runCheckPhase, type CheckPhaseRecord } from '../scripts/lib/check-phase.mts';
import { sha256 } from '../scripts/lib/target.mjs';
import { GiB, setup } from './helpers/space.mts';

type Start = CheckPhaseRecord['start'];
const targetId = sha256('snapshot');
const forbidden = () => assert.fail('検査を再起動・結果を再保存した');

function check(id: string, needs: string[] = []) {
  return { id, targetId, definition: sha256(id), inputs: sha256('inputs'), dependencies: sha256('deps'),
    environment: sha256('tools'), predecessors: needs.map(id => ({ id, artifacts: sha256(id + '-output') })) };
}

function finish(start: Start, state: 'passed' | 'failed' = 'passed') {
  return { start, result: { state, stopped: true, evidence: sha256(start.generation + state),
    artifacts: sha256(start.id + '-output') } };
}

function current({ start, result }: CheckPhaseRecord) {
  assert.ok(result);
  return { ...start, artifacts: result.artifacts, evidence: result.evidence };
}

function fixture(t: TestContext) {
  const { options, volume, job } = setup(t);
  const task = job('Sample');
  const memory = { availableBytes: 6 * GiB, committedBytes: 8 * GiB, commitLimitBytes: 16 * GiB,
    pageFileBytes: 4 * GiB, pageFileUsedBytes: GiB };
  options.measure = () => ({ volume, freeBytes: 60 * GiB, memory });
  const plan = { ...task.key, drive: 'C', system: 'windows' as const, bytes: GiB, memoryBytes: 4 * GiB };
  const records = new Map<string, CheckPhaseRecord>();
  const last = () => task.status().reservations.at(-1);
  const save = (record: CheckPhaseRecord) => {
    records.set(record.start.generation, structuredClone(record));
    return true;
  };
  const run = async (id: string, needs: string[] = [], state: 'passed' | 'failed' = 'passed') => {
    const result = await runCheckPhase(options, task.dir, plan, check(id, needs), {
      previous: last()?.generation ?? null, save, execute: start => finish(start, state),
    });
    assert.equal(result.state, state);
    assert.ok(result.phase.state === 'released');
    const record = records.get(result.phase.generation);
    assert.ok(record);
    return current(record);
  };
  const reuse = (checks: ReturnType<typeof current>[], full = false, unstarted: string[] = []) =>
    reusableCheckPhases(options, task.dir, { ...task.key, targetId }, checks, [...records.values()].reverse(), full, unstarted);
  return { options, task, job, plan, memory, last, save, records, run, reuse };
}

test('工程ごとの直前判定後に起動し、停止原本を保存してから解放する。次の不足時は理由を返す', async t => {
  const { options, task, plan, memory, save, records, last } = fixture(t);
  let previous: string | null = null;
  for (const [id, amount] of [['build', 4], ['business', 2], ['db', 3]] as const) {
    const request = { ...plan, memoryBytes: amount * GiB };
    memory.availableBytes = GiB;
    const held = await runCheckPhase(options, task.dir, request, check(id), { previous, save: forbidden, execute: forbidden });
    // この工程に必要な量だけを確保できた後も、開始と直前の両方を通す。
    assert.ok(held.phase.state === 'held' && held.phase.at === 'start');
    assert.equal(held.phase.report.reason, 'physical-memory');
    assert.equal(held.state, 'not-run');
    memory.availableBytes = (amount + 1) * GiB;
    const result = await runCheckPhase(options, task.dir, request, check(id), {
      previous, save: async record => {
        assert.equal(last()?.active, true);
        assert.equal(last()?.memoryBytes, amount * GiB);
        return save(record);
      }, execute: start => {
        assert.deepEqual(records.get(start.generation), { start });
        assert.equal(start.id, id);
        return finish(start);
      },
    });
    assert.equal(result.state, 'passed');
    assert.ok(result.phase.state === 'released');
    previous = result.phase.generation;
    assert.equal(last()?.active, false);
    assert.ok(records.get(previous)?.result);
  }
  assert.equal(records.size, 3);
});

test('起動前保存断では未起動のまま保持し、非同期保存中に交代した世代でも起動しない', async t => {
  const { options, task, plan, last } = fixture(t);
  const attempt = (previous: string | null, save: (record: CheckPhaseRecord) => boolean) =>
    runCheckPhase(options, task.dir, plan, check('build'), { previous, save, execute: forbidden });
  await assert.rejects(attempt(null, () => false), /space check failed/);
  const first = last();
  assert.ok(first?.active);
  await assert.rejects(attempt(first.generation, forbidden), /space check failed/);
  task.end(first.generation);
  await assert.rejects(attempt(first.generation, record => {
    task.end(record.start.generation);
    task.started(GiB, { memoryBytes: GiB });
    return true;
  }), /space check failed/);
  assert.ok(last()?.active);
});

test('実行応答断と結果保存の前後で中断し、同世代の停止だけを回収する。解放後は再集約だけ', async t => {
  const { options, task, plan, save, records, last } = fixture(t);
  let launches = 0;
  for (const interruption of ['run', 'save', 'end']) {
    const previous = last()?.generation ?? null;
    await assert.rejects(runCheckPhase(options, task.dir, plan, check('build'), {
      previous, execute: start => {
        launches++;
        if (interruption === 'run') throw new Error('lost');
        return finish(start);
      }, save: record => {
        if (record.result && interruption === 'save') return false;
        if (record.result && interruption === 'end') {
          save(record);
          throw new Error('lost');
        }
        return save(record);
      },
    }), /lost|space check failed/);
    const row = last();
    assert.ok(row?.active);
    const saved = records.get(row.generation);
    assert.ok(saved);
    assert.equal(!!saved.result, interruption === 'end');
    const actual = finish(saved.start);
    if (!saved.result)
      await assert.rejects(recoverCheckPhase(options, task.dir, plan, saved, actual, () => false));
    assert.ok(last()?.active);
    const recovered = await recoverCheckPhase(options, task.dir, plan, saved, actual, saved.result ? forbidden : save);
    assert.equal(recovered.action, 'released');
    assert.equal(last()?.active, false);
    const complete = records.get(row.generation);
    assert.deepEqual(complete, actual);
    const again = await recoverCheckPhase(options, task.dir, plan, actual, actual, forbidden);
    assert.equal(again.action, 'already-released');
    await assert.rejects(runCheckPhase(options, task.dir, plan, check('build'), {
      previous, execute: forbidden, save: forbidden,
    }), /space check failed/);
  }
  assert.equal(launches, 3);
});

test('別所有者、別世代、違う結果、停止不明、原本不足のまま解放しない', async t => {
  const { options, task, job, plan, save, records, last } = fixture(t);
  const other = job(plan.workId, 'Other');
  const unknown = await runCheckPhase(options, task.dir, plan, check('build'), {
    previous: null, save, execute: start => finish({ ...start, generation: sha256('wrong') }),
  });
  assert.equal(unknown.state, 'unconfirmed');
  const [pending] = records.values();
  const actual = finish(pending.start);
  for (const mismatched of [
    { ...actual, start: { ...pending.start, id: 'another' } },
    { ...actual, start: { ...pending.start, generation: sha256('old') } },
    { ...actual, result: { ...actual.result, stopped: false } },
    { ...actual, result: { ...actual.result, evidence: '' } },
  ]) await assert.rejects(recoverCheckPhase(options, task.dir, plan, pending, mismatched, forbidden), /space check failed/);
  await assert.rejects(recoverCheckPhase(options, other.dir, plan, pending, actual, forbidden), /space check failed/);
  await assert.rejects(recoverCheckPhase(options, task.dir, plan, actual, finish(pending.start, 'failed'), forbidden));
  assert.ok(last()?.active);
  await recoverCheckPhase(options, task.dir, plan, pending, actual, save);
  const next = task.started(GiB, { memoryBytes: GiB });
  await assert.rejects(recoverCheckPhase(options, task.dir, plan, actual, actual, forbidden));
  assert.equal(last()?.generation, next.generation);
  assert.ok(last()?.active);
});

test('同じ対象の成功だけを継承し、後の失敗と成果物が変わらない再実行も依存先へ反映する', async t => {
  const { run, reuse, records } = fixture(t);
  const build = await run('build'), suite = await run('suite', ['build']), lint = await run('lint');
  const failed = await run('db', ['suite'], 'failed');
  const all = [build, suite, lint, failed];
  assert.deepEqual(reuse(all), ['build', 'suite', 'lint']);
  assert.deepEqual(reuse(all, true), []);
  for (const key of ['inputs', 'definition', 'targetId', 'environment', 'dependencies', 'evidence', 'artifacts'])
    assert.deepEqual(reuse([{ ...build, [key]: sha256('changed') }, suite, lint]), ['lint'], key);
  const retry = await run('build', [], 'failed');
  assert.deepEqual(reuse(all), ['lint']);
  assert.deepEqual(reuse([retry, suite, lint]), ['lint']);
  const rebuilt = await run('build');
  assert.deepEqual(reuse([rebuilt, suite, lint]), ['build', 'lint']);
  records.delete(rebuilt.generation);
  assert.deepEqual(reuse(all), []);
});

test('直前保留は未解放中に継承せず、未起動を原本でも確かめて解放したときだけ前の成功を残す', async t => {
  const { options, task, plan, run, reuse } = fixture(t);
  const build = await run('build');
  const measure = options.measure;
  let samples = 0;
  options.measure = () => ++samples === 2 ? { ...measure(), memory: null } : measure();
  const result = await runCheckPhase(options, task.dir, plan, check('db'), {
    previous: build.generation, save: forbidden, execute: forbidden,
  });
  assert.ok(result.phase.state === 'held' && result.phase.at === 'before');
  const skipped = [result.phase.generation];
  assert.deepEqual(reuse([build], false, skipped), []);
  task.end(result.phase.generation);
  assert.deepEqual(reuse([build]), []);
  assert.deepEqual(reuse([build], false, skipped), ['build']);
  assert.deepEqual(reuse([build], true, skipped), []);
});

test('開始時の計測前に別世代が完了しても、古い依頼では起動しない', async t => {
  const { options, task, plan, save, last } = fixture(t);
  let inserted = false;
  const observeGuest = () => {
    if (!inserted) {
      inserted = true;
      const other = task.started(GiB, { memoryBytes: GiB });
      task.end(other.generation);
    }
    return { freeBytes: 45 * GiB, observed: Date.now() };
  };
  await assert.rejects(runCheckPhase(options, task.dir, { ...plan, system: 'wsl', observeGuest },
    check('build'), { previous: null, save, execute: forbidden }), /space check failed/);
  assert.equal(task.status().reservations.length, 2);
  assert.ok(last()?.active);
});

test('終了時の計測に失敗したら原本を残し、回復後は失敗を成功に変えず終了処理だけを行う', async t => {
  const { options, task, plan, save, last, records, reuse } = fixture(t);
  const measure = options.measure;
  let missing = false;
  options.measure = () => {
    if (missing) throw new Error('missing volume');
    return measure();
  };
  await assert.rejects(runCheckPhase(options, task.dir, plan, check('build'), {
    previous: null, save, execute: start => {
      missing = true;
      return finish(start, 'failed');
    },
  }), /space check failed/);
  const [saved] = records.values();
  assert.equal(saved.result?.state, 'failed');
  assert.ok(last()?.active);
  options.measure = measure;
  const actual = finish(saved.start, 'failed');
  const recovered = await recoverCheckPhase(options, task.dir, plan, saved, actual, forbidden);
  assert.equal(recovered.result.state, 'failed');
  assert.equal(last()?.active, false);
  assert.deepEqual(reuse([current(saved)]), []);
});
