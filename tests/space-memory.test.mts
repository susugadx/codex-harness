import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { memoryPressure } from '../scripts/lib/space-memory.mjs';
import { spaceCommand } from '../scripts/lib/space.mjs';
import { GiB, setup } from './helpers/space.mjs';

const normal = { availableBytes: 6 * GiB, committedBytes: 9 * GiB, commitLimitBytes: 16 * GiB,
  pageFileBytes: 4 * GiB, pageFileUsedBytes: GiB };

function fixture(t: TestContext) {
  const base = setup(t);
  const sensor: { memory: unknown; freeBytes: number } = { memory: normal, freeBytes: 60 * GiB };
  const measure = (drive = 'C') => ({ ...sensor, volume: drive === 'D' ? base.volume + '1' : base.volume });
  base.options.measure = measure;
  const check = () => spaceCommand({ root: base.root, measure }, 'check', null, { drive: 'C', system: 'windows' });
  return { ...base, sensor, check };
}

test('ディスクの予定とは別に余裕を見込み、物理・コミットのどちらも差引後ゼロなら開始しない', t => {
  const { job, sensor } = fixture(t);
  const a = job('Memory');
  for (const memoryBytes of [0, null, '1', 1.25, -1, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => a.start(GiB, { memoryBytes }));
  assert.equal(a.start(GiB, { memoryBytes: 6 * GiB }).reason, 'physical-memory');
  sensor.memory = { ...normal, committedBytes: 11 * GiB };
  assert.equal(a.start(GiB, { memoryBytes: 5 * GiB }).reason, 'commit-limit');
  assert.deepEqual(a.call('status').reservations, []);
  const run = a.start(9 * GiB, { memoryBytes: 5 * GiB - 1 });
  assert.equal(run.memory.commitRemainingBytes, 1);
  assert.equal(run.windows.remainingBytes, 51 * GiB);
  assert.ok(a.end(run.generation).released);
});

test('別ドライブの WSL と競合し、自分の予約だけを除いて再判定する', t => {
  const { job, check, sensor } = fixture(t);
  const a = job('Host'), b = job('Guest');
  const host = a.start(GiB, { memoryBytes: 3 * GiB });
  const guest = { drive: 'D', system: 'wsl', observation: { freeBytes: 25 * GiB, observed: Date.now() } };
  const held = b.start(GiB, { ...guest, memoryBytes: 3 * GiB });
  assert.equal(held.reason, 'physical-memory');
  assert.equal(held.windows.reservedBytes, 0);
  assert.equal(held.memory.reservedBytes, 3 * GiB);
  const second = b.start(GiB, { ...guest, memoryBytes: 2 * GiB });
  assert.equal(check().memory.reservedBytes, 5 * GiB);
  const lease = { drive: 'C', generation: host.generation };
  const report = a.call('resume', lease);
  assert.equal(report.memory.physicalRemainingBytes, GiB);
  assert.equal(report.memory.reservedBytes, 2 * GiB);
  assert.throws(() => a.call('before', { ...lease, memoryBytes: 1 }));
  sensor.memory = { ...normal, committedBytes: 11 * GiB };
  assert.equal(a.call('before', lease).reason, 'commit-limit');
  assert.ok(b.call('end', { drive: 'D', generation: second.generation, stopped: true }).released);
  assert.equal(a.call('before', lease).generation, lease.generation);
  assert.equal(a.end(host.generation).after.memory.reservedBytes, 0);
});

test('ページファイル増加後の空きと上限を使い、生成直前の悪化と同一世代の回復を扱う', t => {
  const { job, sensor, root } = fixture(t);
  const a = job('Growth');
  const { generation } = a.start(GiB, { memoryBytes: 3 * GiB });
  const lease = { drive: 'C', generation };
  const sample = { ...lease, size: 128 };
  sensor.memory = { ...normal, committedBytes: 14 * GiB };
  assert.equal(a.call('resume', lease).reason, 'commit-limit');
  sensor.memory = { ...normal, committedBytes: 14 * GiB, commitLimitBytes: 18 * GiB,
    pageFileBytes: 6 * GiB, pageFileUsedBytes: 2 * GiB };
  sensor.freeBytes = 11 * GiB;
  const before = a.call('before', lease);
  assert.equal(before.generation, generation);
  assert.equal(before.windows.remainingBytes, 10 * GiB);
  assert.equal(before.memory.commitRemainingBytes, GiB);
  sensor.freeBytes--;
  assert.equal(a.call('generate', sample).reason, 'hold');
  sensor.freeBytes++;
  sensor.memory = { ...normal, availableBytes: GiB };
  assert.equal(a.call('generate', sample).reason, 'physical-memory');
  assert.equal(existsSync(join(root, generation + '.sample')), false);
  sensor.memory = { ...normal, pageFileBytes: 0, pageFileUsedBytes: 0 };
  assert.ok(a.call('generate', sample).generated);
  const ended = a.end(generation);
  assert.equal(ended.start.memory.sample.pageFileBytes, 4 * GiB);
  assert.equal(ended.before.memory.sample.pageFileBytes, 0);
});

test('測定不能時の保留と照会・停止後解放を分け、入力や端末の付加情報を保存しない', t => {
  const { job, sensor, check, root } = fixture(t);
  const a = job('Unknown');
  const plan = { memoryBytes: GiB };
  sensor.memory = { ...normal, machineName: 'PRIVATE' };
  const { generation } = a.start(GiB, plan);
  const lease = { drive: 'C', generation };
  for (const bad of [null, { ...normal, availableBytes: null }, { ...normal, commitLimitBytes: 1 },
    { ...normal, pageFileUsedBytes: 8 * GiB }, { ...normal, pageFileBytes: undefined }]) {
    sensor.memory = bad;
    const held = a.call('before', lease);
    assert.equal(held.reason, 'memory-unknown');
    assert.equal(held.lightAllowed, true);
    assert.equal(check().memory.reason, 'memory-unknown');
    assert.equal(a.call('status').reservations[0].active, true);
  }
  assert.throws(() => a.call('end', { ...lease, stopped: false }));
  assert.ok(a.end(generation).released);
  assert.equal(a.start(GiB, plan).reason, 'memory-unknown');
  assert.doesNotMatch(readFileSync(join(root, 'space.json'), 'utf8'), /PRIVATE/);
  assert.equal(memoryPressure(normal, [{ memoryBytes: Number.MAX_SAFE_INTEGER }], 1).reason, 'memory-unknown');
});

test('旧予約の予定をゼロ扱いせず、新旧どちらを先に取っても混在を保留する', t => {
  const { job, check } = fixture(t);
  const old = job('Old'), next = job('New');
  const first = old.start(GiB);
  assert.equal(check().memory.reservedBytes, null);
  assert.equal(next.start(GiB, { memoryBytes: GiB, drive: 'D' }).reason, 'memory-unknown');
  assert.ok(old.end(first.generation).released);
  const second = next.start(GiB, { memoryBytes: GiB });
  assert.equal(old.start(GiB, { drive: 'D' }).reason, 'memory-unknown');
  assert.ok(next.end(second.generation).released);
  assert.ok(old.start(GiB).allowed);
});

test('8 MiB 近くで旧行の解放余地を保ち、メモリ付きは 6 KiB 確保してから開始する', t => {
  const { job, sensor, root } = fixture(t);
  const a = job('A'.repeat(80), 'Long');
  const length = Buffer.byteLength;
  let room = 4600;
  t.mock.method(Buffer, 'byteLength', (text: string, encoding?: BufferEncoding) =>
    length(text, encoding) + (typeof text === 'string' && text.startsWith('{"data":{"version":1,') ?
      8 * 1024 ** 2 - room : 0));
  const maximum = Number.MAX_SAFE_INTEGER;
  const observation = { observed: Date.now(), freeBytes: maximum };
  const plan = { memoryBytes: 2e15, system: 'wsl', observation };
  sensor.memory = { availableBytes: maximum, committedBytes: 1e15, commitLimitBytes: maximum,
    pageFileBytes: maximum, pageFileUsedBytes: maximum };
  sensor.freeBytes = maximum;
  assert.throws(() => a.start(2e15, plan));
  const legacy = a.start(2e15);
  assert.ok(a.end(legacy.generation).released);
  const file = join(root, 'space.json');
  room = readFileSync(file).length + 6144 + 1;
  const { generation } = a.start(2e15, plan);
  const lease = { drive: 'C', generation, observation };
  assert.ok(a.call('resume', lease).allowed);
  assert.ok(a.call('before', lease).allowed);
  assert.ok(a.call('end', { ...lease, stopped: true }).released);
  assert.ok(readFileSync(file).length <= room);
});
