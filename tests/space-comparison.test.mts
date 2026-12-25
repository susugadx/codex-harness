import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { simulateReservations, type ReservationComparison } from '../scripts/lib/space-comparison.mjs';
import { runSpacePhase } from '../scripts/lib/space-phases.mjs';
import { spaceCommand } from '../scripts/lib/space.mjs';
import { fields, GiB, setup, text } from './helpers/space.mts';

const sample = { availableBytes: 700, committedBytes: 1200, commitLimitBytes: 1800,
  pageFileBytes: 0, pageFileUsedBytes: 0 };
const identity = { owner: 'a'.repeat(64), generation: 'b'.repeat(64), stage: 'build' };
const peer = { ...identity, active: true, system: 'windows' as const, memoryBytes: 500 };
const observed = { ...identity, memoryBytes: 500, observationId: 'sample1' };
const running = { ...observed, state: 'running', source: 'exclusive-windows', allocation: 'group1',
  physical: { reflectedMinBytes: 350, additionalMaxBytes: 250 },
  commit: { reflectedMinBytes: 320, additionalMaxBytes: 100 } };

function observation(others: Parameters<typeof simulateReservations>[0]['others'] = [peer], reading: unknown = sample) {
  return { sample: reading, others, plannedBytes: 400, observationId: observed.observationId, blocker: null };
}

test('物理は追加需要を残し、コミットは反映済み下限で止める。どちらも正の時だけ短縮の候補', () => {
  const compare = (availableBytes: number, commitLimitBytes: number) =>
    simulateReservations(observation([peer], { ...sample, availableBytes, commitLimitBytes }), [running]);
  const result = compare(700, 1800);
  assert.deepEqual([result.currentReason, result.physicalRemainingBytes, result.commitRemainingBytes],
    ['physical-memory', -200, -300]);
  assert.deepEqual([result.physicalCreditBytes, result.commitCreditBytes], [250, 320]);
  assert.deepEqual([result.candidatePhysicalBytes, result.candidateCommitBytes], [50, 20]);
  assert.ok(result.simulated && result.candidateOnly && !('allowed' in result));
  assert.ok(compare(901, 1800).candidateOnly);
  assert.equal(compare(650, 1800).candidateOnly, false);
  assert.equal(compare(700, 1780).candidateOnly, false);
  assert.equal(compare(901, 2101).candidateOnly, false);
  for (const blocker of ['hold', 'recover', 'parallel', 'unknown'] as const)
    assert.equal(simulateReservations({ ...observation(), blocker }, [running]).candidateOnly, false);
});

test('未使用、帰属外、未確認は全額を残す。独立に確定した他の予約だけを補正する', () => {
  const second = { owner: 'c'.repeat(64), generation: 'd'.repeat(64), stage: 'test' };
  const others = [peer, { ...peer, ...second, memoryBytes: 10 }];
  const unused = { ...second, memoryBytes: 10, observationId: observed.observationId, state: 'unused' };
  const first = simulateReservations(observation(others), [unused, running]);
  assert.deepEqual([first.unused, first.running, first.unknown, first.candidateOnly], [1, 1, 0, true]);
  const missing = simulateReservations(observation(others), [running]);
  assert.deepEqual([missing.unknown, missing.candidatePhysicalBytes, missing.candidateCommitBytes], [1, 40, 10]);
  const partial = simulateReservations(observation(others),
    [running, { ...unused, state: 'running', source: 'exclusive-windows', allocation: 'group2' }]);
  assert.deepEqual([partial.running, partial.physicalCreditBytes, partial.commitCreditBytes], [2, 250, 320]);
  for (const extra of [
    { ...unused, state: 'running', source: 'other-app', allocation: running.allocation },
    { ...unused, state: 'running', source: 'other-app', commit: { reflectedMinBytes: 1201 } },
    { ...unused, state: 'running', source: 'wsl', physical: { additionalMaxBytes: 11 } },
  ]) {
    const result = simulateReservations(observation(others), [running, extra]);
    assert.equal(result.physicalCreditBytes, 0);
    assert.equal(result.candidateOnly, false);
  }
});

test('排他的な割当の申告は実行中の Windows 予約と識別できる割当に限る', () => {
  const second = { ...peer, owner: 'c'.repeat(64), generation: 'd'.repeat(64), memoryBytes: 10 };
  const entry = { ...second, observationId: observed.observationId, state: 'running' };
  const claimed = { ...entry, source: 'exclusive-windows' };
  const known = { ...claimed, allocation: 'group2' };
  const rows = [peer, second];
  for (const [others, item] of [
    [rows, claimed],
    [rows, { ...claimed, commit: { reflectedMinBytes: 900 } }],
    [rows, { ...claimed, state: 'unused' }],
    [[peer, { ...second, system: 'wsl' }], known],
  ] as const) {
    for (const evidence of [[running, item], [item, running]]) {
      const result = simulateReservations(observation(others), evidence);
      assert.deepEqual([result.physicalCreditBytes, result.commitCreditBytes, result.candidateOnly], [0, 0, false]);
    }
  }
  const result = simulateReservations(observation(rows), [running, entry]);
  assert.deepEqual([result.running, result.physicalCreditBytes, result.commitCreditBytes], [2, 250, 320]);
});

test('同じ総量でも世代別の予約量は交換できず、配列の順序だけなら結果を保つ', () => {
  const second = { ...peer, owner: 'c'.repeat(64), generation: 'd'.repeat(64), memoryBytes: 10 };
  const original = simulateReservations(observation([peer, second]), [running]);
  assert.ok(original.candidateOnly);
  assert.deepEqual(simulateReservations(observation([second, peer]), [running]), original);
  const swapped = [{ ...peer, memoryBytes: 10 }, { ...second, memoryBytes: 500 }];
  // 追加需要だけなら入れ替え後の量でも収まる。世代別の不一致そのものを検出する。
  const bound = { reflectedMinBytes: 5, additionalMaxBytes: 1 };
  const mismatch = { ...running, memoryBytes: 10, physical: bound, commit: bound };
  for (const entry of [simulateReservations(observation(swapped), [running]),
    simulateReservations(observation([peer, second]), [mismatch])]) {
    assert.equal(entry.reservedBytes, original.reservedBytes);
    assert.deepEqual([entry.running, entry.unknown, entry.physicalCreditBytes, entry.candidateOnly], [0, 2, 0, false]);
  }
});

test('補正ができない割当も、既知のコミット下限は同じ観測の合計に含める', () => {
  const other = { owner: 'c'.repeat(64), generation: 'd'.repeat(64), stage: 'test' };
  const others = [peer, { ...peer, ...other, memoryBytes: 10 }];
  const base = { ...running, ...other, memoryBytes: 10, allocation: 'group2' };
  for (const reflectedMinBytes of [880, 881, 900]) {
    for (const partial of [
      { ...base, physical: null, commit: { reflectedMinBytes, additionalMaxBytes: 0 } },
      { ...base, physical: { reflectedMinBytes: 1, additionalMaxBytes: 1 }, commit: { reflectedMinBytes } },
    ]) {
      for (const rows of [[partial, running], [running, partial]]) {
        const result = simulateReservations(observation(others), rows);
        // 320 + 880 は全体の実測と一致。欠測行には余力を戻さない。
        assert.deepEqual([result.physicalCreditBytes, result.commitCreditBytes, result.candidateOnly],
          reflectedMinBytes === 880 ? [250, 320, true] : [0, 0, false]);
      }
    }
  }
});

test('同一の予約・時点・工程に帰属しない使用量、矛盾、重複、欠測では短縮を見込まない', () => {
  for (const change of [
    { owner: 'f'.repeat(64) }, { generation: 'e'.repeat(64) }, { stage: 'deploy' },
    { observationId: 'old' }, { state: 'interrupted' }, { allocation: null },
    { source: 'host-delta' }, { source: 'wsl-shared' }, { source: 'other-app' },
    { commit: null }, { commit: { reflectedMinBytes: 1201, additionalMaxBytes: 0 } },
    { physical: { reflectedMinBytes: -1, additionalMaxBytes: 0 } },
    { physical: { reflectedMinBytes: 350, additionalMaxBytes: 501 } },
    { commit: { reflectedMinBytes: 320, additionalMaxBytes: 0.1 } },
  ]) {
    const result = simulateReservations(observation(), [{ ...running, ...change }]);
    assert.deepEqual([result.physicalCreditBytes, result.commitCreditBytes, result.candidateOnly], [0, 0, false]);
  }
  for (const row of [{ ...peer, system: 'wsl' as const }, { ...peer, active: false },
    { ...peer, scratch: { phase: 'creating' as const } }, { ...peer, memoryBytes: 499 }])
    assert.equal(simulateReservations(observation([row]), [running]).physicalCreditBytes, 0);
  assert.equal(simulateReservations(observation(), [running, running]).physicalCreditBytes, 0);
  const unknown = simulateReservations(observation([peer], null), [running]);
  assert.deepEqual([unknown.candidatePhysicalBytes, unknown.candidateCommitBytes, unknown.candidateOnly],
    [null, null, false]);
});

test('開始、復帰、直前の実際の判定で自己を二重計上せず、競合と急増・中断後の世代を再確認する', t => {
  const { options, volume, job, root } = setup(t);
  const a = job('First'), b = job('Second');
  const plan = { drive: 'C', system: 'windows', bytes: GiB, memoryBytes: 400 };
  const snapshots: ReservationComparison[] = [];
  let collisions = 0, calls = 0;
  let memory: unknown = { ...sample, availableBytes: 1000, commitLimitBytes: 2200 };
  options.measure = () => ({ volume, memory, freeBytes: 60 * GiB });
  const first = a.started(GiB, { memoryBytes: 500 });
  const observeComparison = (result: ReservationComparison) => snapshots.push(result);
  const observe = (command: string, args: object) => spaceCommand({
    root, observeComparison, measure: () => {
      calls++;
      if (calls === 1) {
        assert.throws(() => spaceCommand({ ...options, observeComparison }, 'start', b.dir, { ...b.key, ...plan }),
          { code: 'EEXIST' });
        collisions++;
      }
      return options.measure();
    },
  }, command, b.dir, { ...b.key, ...args });
  const generation = text(fields(observe('start', plan)).generation);
  const lease = { drive: 'C', generation };
  assert.equal(collisions, 1);
  assert.equal(snapshots.length, 1);
  memory = sample;
  assert.equal(fields(observe('resume', lease)).reason, 'physical-memory');
  assert.throws(() => a.call('end', { drive: 'C', generation: first.generation, stopped: false }));
  assert.equal(fields(observe('before', lease)).reason, 'physical-memory');
  assert.ok(a.end(first.generation).released);
  assert.equal(fields(observe('before', lease)).generation, generation);
  assert.ok(b.end(generation).released);
  assert.throws(() => observe('before', lease));
  assert.equal(snapshots.length, 4);
  assert.deepEqual(snapshots.map(s => [s.reservedBytes, s.unknown, s.currentReason]), [
    [500, 1, null], [500, 1, 'physical-memory'], [500, 1, 'physical-memory'], [0, 0, null],
  ]);
  assert.ok(snapshots.every(s => !s.simulated && !s.candidateOnly && s.plannedBytes === 400));
  assert.doesNotMatch(JSON.stringify(snapshots), /First|Second|generation|owner|ledger/);
  assert.doesNotMatch(readFileSync(join(root, 'space.json'), 'utf8'), /candidateOnly|physicalCreditBytes/);
});

test('通知は確定・解錠後だけに行い、同期例外と非同期の失敗で操作結果を変更しない', async t => {
  const { root, volume, job } = setup(t);
  const task = job('Notify');
  const input = { ...task.key, drive: 'C' };
  const locks: boolean[] = [];
  let memory: unknown = sample;
  const options = { root, measure: () => ({ volume, memory, freeBytes: 60 * GiB }) };
  const result = fields(spaceCommand({ ...options, observeComparison: observation => {
    locks.push(existsSync(join(root, 'space.lock')), existsSync(join(task.dir, 'parent.lock')));
    observation.plannedBytes = 1;
    throw new Error('observer');
  } }, 'start', task.dir, { ...input, system: 'windows', memoryBytes: 400, bytes: GiB }));
  assert.deepEqual(locks, [false, false]);
  assert.equal(fields(result.memory).plannedBytes, 400);
  const generation = text(result.generation);
  assert.equal(task.status().reservations[0].generation, generation);
  memory = null;
  const events: ReservationComparison[] = [];
  const held = fields(spaceCommand({ ...options, observeComparison: async observation => {
    events.push(observation);
    throw new Error('async observer');
  } }, 'before', task.dir, { ...input, generation }));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(held.reason, 'memory-unknown');
  assert.equal(events[0].candidatePhysicalBytes, null);
  assert.ok(task.end(generation).released);
});

test('別工程が実行中に競合・急増が起きても比較で開始せず、停止確認後に新世代で再計測する', async t => {
  const { options, volume, job } = setup(t);
  const first = job('Build'), second = job('Check');
  const events: ReservationComparison[] = [];
  let availableBytes = 1000;
  const observe = {
    root: options.root,
    measure: () => ({ volume, freeBytes: 60 * GiB, memory: { ...sample, availableBytes, commitLimitBytes: 2500 } }),
    observeComparison: (event: ReservationComparison) => events.push(event),
  };
  const plan = { drive: 'C', system: 'windows' as const, bytes: GiB, memoryBytes: 600 };
  const barrier = Promise.withResolvers<void>();
  const running = runSpacePhase(observe, first.dir, { ...first.key, ...plan }, async generation => {
    await barrier.promise;
    return { generation, stopped: false, success: false };
  });
  const starts: string[] = [];
  const next = () => runSpacePhase(observe, second.dir, { ...second.key, ...plan }, generation => {
    starts.push(generation);
    return { generation, stopped: true, success: true };
  });
  assert.equal((await next()).state, 'held');
  assert.equal(events.at(-1)?.reservedBytes, 600);
  barrier.resolve();
  const lost = await running;
  assert.ok(lost.state === 'unconfirmed');
  assert.equal((await next()).state, 'held');
  assert.equal(starts.length, 0);
  assert.ok(first.end(lost.generation).released);
  availableBytes = 500;
  assert.equal((await next()).state, 'held');
  assert.equal(events.at(-1)?.reservedBytes, 0);
  availableBytes = 1000;
  assert.equal((await next()).state, 'released');
  assert.equal(starts.length, 1);
  assert.notEqual(starts[0], lost.generation);
  assert.equal(events.length, 7);
  assert.ok(events.every(event => !event.candidateOnly && !event.simulated));
});
