import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { spaceCommand } from '../scripts/lib/space.mjs';
import { createLedger, reserve, resumeLedger } from '../scripts/lib/work.mjs';
import { list } from '../scripts/lib/work-trials.mjs';
import { setup, GiB, check as checkSpace, fields, text, entry as item, response } from './helpers/space.mts';
import { ledgerDirectory } from './helpers/ledger-directory.mts';

test('同じ台帳の最終解放まで8 MiBを超える更新を保留し、回収を再試行できる',
  { skip: process.platform !== 'win32' }, t => {
    const { job, home, root } = setup(t);
    t.mock.method(os, 'homedir', () => home);
    const a = job('Limit'), other = job('Limit', 'Other');
    const first = a.started(GiB).generation;
    const length = Buffer.byteLength;
    let excess = 0;
    t.mock.method(Buffer, 'byteLength', (text: string, encoding?: BufferEncoding) =>
      typeof text === 'string' && text.startsWith('{\n  "workId":') ?
        8 * 1024 ** 2 + excess : length(text, encoding));
    resumeLedger(a.dir, 'Limit', work => {
      reserve(work, { role: 'parent', agent: 'other', id: 'next', task: 'next' }, 3);
      return work;
    });
    const second = a.started(GiB, { attempt: 'next' }).generation;
    const original = readFileSync(join(a.dir, 'work.json'));
    excess = 1;
    const blocked = () => assert.throws(a.complete, { code: 'SPACE_RESERVATIONS_ACTIVE' });
    blocked();
    other.complete();
    assert.ok(a.end(first).released);
    blocked();
    assert.deepEqual(readFileSync(join(a.dir, 'work.json')), original);
    assert.equal(a.status({ attempt: 'next' }).reservations[0].generation, second);
    assert.ok(a.end(second, { attempt: 'next' }).released);
    const book = join(root, 'space.json');
    const saved = readFileSync(book);
    writeFileSync(book, '{}');
    assert.throws(a.complete);
    writeFileSync(book, saved);
    a.complete();
    assert.equal(item(response(readFileSync(join(a.dir, 'work.json'), 'utf8')).attempts).state, 'completed');
  });

test('台帳と試行のキー順だけが変わっても所有と予約世代を維持する', t => {
  const { job } = setup(t);
  const a = job('Order'), other = job('Order', 'Different');
  resumeLedger(a.dir, 'Order', work => {
    reserve(work, { role: 'parent', agent: 'other', id: 'next', task: 'next' }, 3);
    return work;
  });
  const { generation } = a.started(GiB);
  const reverse = (object: unknown) => Object.fromEntries(Object.entries(fields(object)).reverse());
  resumeLedger(a.dir, 'Order', work => {
    assert.ok(list(work.attempts));
    return { ...reverse(work), attempts: work.attempts.map(reverse) };
  });
  assert.equal(a.status().reservations[0].generation, generation);
  const path = join(a.dir, 'work.json');
  const reordered = readFileSync(path, 'utf8');
  for (const change of ['header', 'trial']) {
    const work = response(reordered);
    if (change === 'header') fields(work.budget).parallel = 3;
    else item(work.attempts).agent = 'another';
    writeFileSync(path, JSON.stringify(work));
    assert.deepEqual(a.status().reservations, []);
    assert.throws(() => a.requestEnd(generation));
  }
  writeFileSync(path, reordered);
  assert.equal(a.status().reservations[0].generation, generation);
  assert.throws(() => a.requestStart(GiB));
  assert.throws(() => other.requestEnd(generation));
  a.complete();
  assert.equal(a.status().reservations.length, 1);
  assert.ok(a.end(generation).released);
  assert.throws(() => a.requestEnd(generation));
});

test('旧予約の空の試料欄を維持し、段階が未知の試料は受け付けない', t => {
  const { root, job } = setup(t);
  const a = job('LegacyScratch');
  const { generation } = a.started(GiB);
  const path = join(root, 'space.json');
  const data = fields(response(readFileSync(path, 'utf8')).data);
  const row = item(data.reservations);
  const write = (scratch: unknown) => {
    row.scratch = scratch;
    const checksum = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    writeFileSync(path, JSON.stringify({ data, checksum }));
  };
  write({ phase: 'unknown' });
  assert.throws(() => a.call('status'));
  for (const scratch of [null, false, '', 0]) {
    write(scratch);
    assert.equal(a.status().reservations[0].scratch, scratch);
    assert.ok(a.measure('resume', { drive: 'C', generation }).allowed);
  }
  assert.equal(a.end(generation).candidate, false);
});

test('負の開始時刻を認める旧4経路だけは従来どおり予約と解放ができる', t => {
  const { root, options } = setup(t);
  const dir = join(root, '..', 'Legacy');
  assert.throws(() => createLedger(dir, 'Legacy', { reviewMode: 'two-source' }, -1));
  createLedger(dir, 'Legacy', { reviewMode: 'four-source' }, -1);
  resumeLedger(dir, 'Legacy', work => {
    reserve(work, { role: 'parent', agent: 'lead', id: 'build' }, 1);
    return work;
  });
  const key = { workId: 'Legacy', attempt: 'build', drive: 'C' };
  const start = spaceCommand(options, 'start', dir, { ...key, system: 'windows', bytes: GiB });
  assert.ok('generation' in start);
  const end = spaceCommand(options, 'end', dir, { ...key, generation: start.generation, stopped: true });
  assert.ok('released' in end && end.released);
});

test('一時ファイル作成前の失敗は残留と区別し、試料作成前後で再開を分ける', t => {
  for (const failAt of [1, 2]) {
    const { root, job } = setup(t);
    const a = job('Create');
    const { generation } = a.started(GiB);
    const key = { drive: 'C', generation };
    let saves = 0;
    const open = fs.openSync;
    const restore = failSave(t, 'openSync', (file, ...args) => {
      if (String(file).endsWith('space.pending') && ++saves === failAt)
        throw Object.assign(new Error('simulated'), { code: 'ENOSPC' });
      return open(file, ...args);
    });
    try { assert.throws(() => a.call('generate', { ...key, size: 32 }), { code: 'ENOSPC' }); }
    finally { restore(); }
    const status = a.status();
    assert.equal(status.pendingSave, undefined);
    assert.equal(fs.existsSync(join(root, generation + '.sample')), failAt === 2);
    if (failAt === 1) assert.ok(a.measure('resume', key).allowed);
    else {
      assert.equal(fields(status.reservations[0].scratch).phase, 'creating');
      assert.throws(() => a.call('resume', key));
    }
    assert.ok(a.end(generation).released);
  }
});

test('試料生成の中断時は同じ世代の再開と直前許可を保留し、照会と停止後の解放は許す', t => {
  const { job, root } = setup(t);
  const a = job('Interrupted');
  const { generation } = a.started(GiB);
  const key = { drive: 'C', generation };
  const existing = join(root, generation + '.sample');
  writeFileSync(existing, 'keep');
  assert.throws(() => a.call('generate', { ...key, size: 32 }), { code: 'EEXIST' });
  for (const op of ['resume', 'before'] as const) assert.throws(() => a.call(op, key));
  assert.equal(fields(a.status().reservations[0].scratch).phase, 'creating');
  assert.equal(a.end(generation).candidate, false);
  const next = { drive: 'C', generation: a.started(GiB).generation };
  assert.ok(a.generate({ ...next, size: 32 }).allowed);
  for (const op of ['resume', 'before'] as const) assert.ok(a.measure(op, next).allowed);
  assert.ok(a.end(next.generation).candidate);
  assert.equal(readFileSync(existing, 'utf8'), 'keep');
});

test('識別不能と空きだけの欠測、識別済みで予約なしを区別する', t => {
  const { options, job, volume } = setup(t);
  const a = job('A'), b = job('B');
  const { generation } = a.started(GiB);
  const check = () => checkSpace(options);
  const normal = options.measure;
  options.measure = () => { throw Error(); };
  assert.equal(check().active, null);
  assert.equal(check().windows.reservedBytes, null);
  assert.throws(() => a.requestEnd(generation));
  options.measure = () => ({ volume: volume + '1', freeBytes: null });
  assert.throws(() => a.requestEnd(generation));
  options.measure = () => ({ volume, freeBytes: null });
  assert.equal(check().active, 1);
  assert.equal(check().windows.reservedBytes, GiB);
  assert.equal(check().allowed, false);
  assert.equal(b.start(GiB).allowed, false);
  assert.throws(() => b.requestEnd(generation));
  const key = { generation, drive: 'C' };
  assert.throws(() => a.call('end', { ...key, stopped: false }));
  assert.equal(a.measure('before', key).allowed, false);
  assert.equal(a.generate({ ...key, size: 64 }).allowed, false);
  const end = a.end(generation);
  assert.ok(end.released);
  assert.equal(end.after.windows.freeBytes, null);
  assert.equal(end.after.windows.level, 'unknown');
  assert.equal(check().active, 0);
  assert.equal(check().windows.reservedBytes, 0);
  assert.throws(() => a.requestEnd(generation));
  options.measure = normal;
  const next = a.started(GiB);
  assert.ok(next.allowed);
  assert.throws(() => a.requestEnd(generation));
  assert.ok(a.end(next.generation).released);
});

function failSave<K extends 'openSync' | 'writeFileSync' | 'renameSync'>(t: TestContext, method: K, change: typeof fs[K]) {
  const hook = t.mock.method(fs, method, change);
  syncBuiltinESMExports();
  return () => { hook.mock.restore(); syncBuiltinESMExports(); };
}

test('公開前の書き込み失敗・置換失敗を繰り返しても原本と他のファイルを保つ',
  { skip: process.platform !== 'win32' }, t => {
    const { root, job, volume, options } = setup(t);
    const a = job('Interrupted');
    const { generation } = a.started(GiB);
    const file = join(root, 'space.json');
    const original = readFileSync(file);
    const unrelated = join(root, 'old.tmp');
    writeFileSync(unrelated, 'keep');
    const write = writeFileSync;
    options.measure = () => ({ volume, freeBytes: null });
    for (const method of ['writeFileSync', 'renameSync', 'renameSync'] as const) {
      const restore = failSave(t, method, (target: fs.PathLike | number, data: unknown) => {
        if (method === 'writeFileSync') write(target, text(data).slice(0, 11));
        throw new Error('simulated failure');
      });
      try { assert.throws(() => a.requestEnd(generation)); }
      finally { restore(); }
      assert.deepEqual(readFileSync(file), original);
      assert.equal(a.status().reservations[0].active, true);
      assert.deepEqual(fs.readdirSync(root).sort(), ['old.tmp', 'space.json']);
      assert.equal(readFileSync(unrelated, 'utf8'), 'keep');
    }
    assert.ok(a.end(generation).released);
    assert.throws(() => a.requestEnd(generation));
  });

test('保存途中の同名衝突、差し替え、リンク、利用中、内容変更では追加書き込みを止める', t => {
  for (const kind of ['exists', 'replace', 'link', 'busy', 'changed']) {
    const { root, job } = setup(t);
    const a = job('Interrupted');
    const { generation } = a.started(GiB);
    const pending = join(root, 'space.pending');
    const original = readFileSync(join(root, 'space.json'));
    if (kind === 'exists') writeFileSync(pending, 'keep');
    else {
      const rename = fs.renameSync;
      let held: number | undefined;
      const restore = failSave(t, 'renameSync', from => {
        if (kind === 'replace') {
          rename(from, from + '.first');
          writeFileSync(from, readFileSync(from + '.first'));
        } else if (kind === 'busy') held = fs.openSync(from, 'r');
        else if (kind === 'changed') writeFileSync(from, Buffer.alloc(fs.statSync(from).size));
        else fs.linkSync(from, from + '.link');
        throw Error('simulated failure');
      });
      try { assert.throws(() => a.requestEnd(generation), { code: 'PENDING_SAVE' }); }
      finally {
        restore();
        if (held !== undefined) fs.closeSync(held);
      }
    }
    const bytes = readFileSync(pending);
    const names = fs.readdirSync(root);
    assert.throws(() => a.requestEnd(generation), { code: 'PENDING_SAVE' });
    assert.equal(a.status().pendingSave, true);
    assert.throws(() => a.call('resume', { drive: 'C', generation }), { code: 'PENDING_SAVE' });
    assert.deepEqual(fs.readdirSync(root), names);
    assert.deepEqual(readFileSync(pending), bytes);
    assert.deepEqual(readFileSync(join(root, 'space.json')), original);
    fs.renameSync(pending, pending + '.held');
    assert.ok(a.end(generation).released);
    assert.throws(() => a.requestEnd(generation));
  }
});

test('専用領域の親の綴りが正規化されても同じ実体で初期化する', t => {
  const parent = ledgerDirectory(t, 'space-canonical-');
  const actual = fs.realpathSync.native(parent);
  const alias = join(parent, 'EXAMPL~1');
  mkdirSync(alias);
  const native = fs.realpathSync.native;
  const hook = t.mock.method(fs.realpathSync, 'native', (path: string) => path === alias ? actual : native(path));
  try {
    const root = join(alias, 'codex-harness-space-v1');
    const measure = () => ({ volume: '1', freeBytes: 26 * GiB });
    assert.throws(() => spaceCommand({ root: join(alias, 'unknown'), measure }, 'init'));
    const result = spaceCommand({ root, measure }, 'init');
    assert.ok('initialized' in result && result.initialized);
    assert.ok(fs.existsSync(join(actual, 'codex-harness-space-v1', 'space.json')));
  } finally { hook.mock.restore(); }
});

test('保存上限近くでは解放に必要な余裕のない予約を取らない', t => {
  const { job } = setup(t);
  const a = job('Last'), b = job('Extra');
  const length = Buffer.byteLength;
  let available = 1500;
  t.mock.method(Buffer, 'byteLength', (text: string, encoding?: BufferEncoding) => {
    const bytes = length(text, encoding);
    return typeof text === 'string' && text.startsWith('{"data":{"version":1,') ?
      bytes + 8 * 1024 ** 2 - available : bytes;
  });
  assert.throws(() => a.requestStart(GiB));
  assert.deepEqual(a.status().reservations, []);
  available = 4600;
  const { generation } = a.started(GiB);
  assert.throws(() => b.requestStart(GiB));
  a.call('resume', { drive: 'C', generation });
  a.call('before', { drive: 'C', generation });
  assert.ok(a.end(generation).released);
  assert.equal(a.status().reservations[0].active, false);
});

test('予約簿を置き換える瞬間も同じ仕事の試行を回収できない', t => {
  const { root, job } = setup(t);
  const a = job('Locked');
  const rename = fs.renameSync;
  let checked = 0;
  const hook = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === join(fs.realpathSync.native(root), 'space.json')) {
      assert.throws(() => a.complete(), { code: 'EEXIST' });
      checked++;
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const { generation } = a.started(GiB);
    a.end(generation);
    assert.equal(checked, 2);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  a.complete();
});

test('開始、復帰、直前、終了の実測を区別し、直前確認なしなら値を補わない', t => {
  const { job, options, volume } = setup(t);
  const a = job('Timing');
  const { generation } = a.started(GiB);
  const request = { generation, drive: 'C' };
  let free = 7;
  options.measure = () => ({ volume, freeBytes: free * GiB });
  assert.equal(a.measure('before', request).allowed, false);
  assert.equal(fields(a.status().reservations[0].before).reason, 'hold');
  free = 35;
  a.call('resume', request);
  free = 32;
  a.call('before', request);
  free = 31;
  const end = a.end(generation);
  const saved = a.status().reservations[0];
  for (const result of [end, saved]) {
    assert.equal(fields(fields(result.start).windows).freeBytes, 26 * GiB);
    assert.equal(fields(fields(result.resume).windows).freeBytes, 35 * GiB);
    assert.equal(fields(fields(result.before).windows).freeBytes, 32 * GiB);
    assert.equal(fields(fields(result.after).windows).freeBytes, 31 * GiB);
  }
  assert.equal(a.end(a.started(GiB).generation).before, null);
});

test('同名の試行も台帳ごとに数え、再開は一度だけ計上し、古い解放は拒否する', t => {
  const { job, options } = setup(t);
  const a = job('Alpha'), b = job('Beta');
  const { generation } = a.started(9 * GiB);
  const key = { generation, drive: 'C' };
  const blocked = b.start(9 * GiB);
  assert.equal(blocked.reason, 'hold');
  assert.equal(blocked.windows.remainingBytes, 8 * GiB);
  assert.equal(b.start(7 * GiB).reason, 'parallel');
  assert.equal(b.status().reservations.length, 0);
  assert.equal(a.measure('resume', key).windows.remainingBytes, 17 * GiB);
  assert.equal(a.measure('before', key).generation, generation);
  assert.throws(() => a.requestStart(GiB));
  assert.throws(() => b.requestEnd(generation));
  assert.throws(() => a.call('end', key));
  assert.throws(() => a.call('before', { ...key, bytes: 1 }));
  assert.equal(a.end(generation).after.windows.reservedBytes, 0);
  const next = a.started(8 * GiB);
  assert.notEqual(next.generation, generation);
  assert.throws(() => a.requestEnd(generation));
  assert.throws(() => a.call('resume', key));
  assert.equal(checkSpace(options).active, 1);
  assert.equal(b.start(8 * GiB).reason, 'parallel');
  a.end(next.generation);
  assert.equal(b.start(9 * GiB).allowed, true);
});

test('制限の境界は差引後の20GiB。異なる実ボリュームは独立し同じ実体の別名は共有する', t => {
  const { job, options } = setup(t);
  options.measure = drive => ({ volume: drive === 'D' ? '2' : '1', freeBytes: 26 * GiB });
  const a = job('First'), b = job('Second');
  const first = a.started(3 * GiB);
  assert.equal(b.start(3 * GiB + 1, { drive: 'E' }).reason, 'parallel');
  const other = b.started(3 * GiB);
  assert.equal(other.allowed, true);
  assert.throws(() => b.requestEnd(first.generation));
  b.end(other.generation);
  assert.equal(b.start(16 * GiB, { drive: 'D' }).allowed, true);
  assert.throws(() => a.call('before', { generation: first.generation, drive: 'D' }));
});

test('WSL のゲストとホストの両方を判定し、不明、古い観測、直前の悪化で止める', t => {
  const { job, options, volume } = setup(t);
  const a = job('Guest'), b = job('Host');
  const guest = (freeBytes: number) => ({ system: 'wsl' as const, observation: { observed: Date.now(), freeBytes } });
  assert.equal(a.start(GiB, { system: 'wsl' }).reason, 'unknown');
  assert.equal(a.start(GiB, { system: 'wsl' as const, observation: { freeBytes: 60 * GiB, observed: Date.now() - 31000 } }).reason, 'unknown');
  assert.equal(a.start(GiB, guest(5 * GiB)).reason, 'recover');
  assert.equal(a.start(17 * GiB, guest(60 * GiB)).reason, 'hold');
  const run = a.started(9 * GiB, guest(60 * GiB));
  assert.equal(run.allowed, true);
  assert.equal(b.start(9 * GiB).reason, 'hold');
  const key = { drive: 'C', generation: run.generation };
  assert.equal(a.measure('resume', key).reason, 'unknown');
  options.measure = () => ({ volume, freeBytes: 13 * GiB });
  const result = a.measure('before', { ...key, observation: guest(60 * GiB).observation });
  assert.equal(result.reason, 'recover');
  assert.equal(result.lightAllowed, true);
  assert.equal(a.status().reservations[0].active, true);
  options.measure = () => { throw new Error('unavailable'); };
  assert.equal(b.start(GiB).reason, 'unknown');
  assert.throws(() => a.requestEnd(run.generation));
});

test('別台帳から予約・解放が重なると処理を保留し、終了後に新しい残量を使う', t => {
  const { job, options, volume } = setup(t);
  const a = job('Writer'), b = job('Concurrent');
  const measure = options.measure;
  let collisions = 0;
  options.measure = () => {
    options.measure = measure;
    assert.throws(() => b.requestStart(9 * GiB), { code: 'EEXIST' });
    collisions++;
    return { volume, freeBytes: 26 * GiB };
  };
  const { generation } = a.started(9 * GiB);
  assert.equal(b.start(9 * GiB).allowed, false);
  options.measure = () => {
    options.measure = measure;
    assert.throws(() => b.requestStart(9 * GiB), { code: 'EEXIST' });
    collisions++;
    return measure();
  };
  a.end(generation);
  assert.equal(collisions, 2);
  assert.equal(b.start(9 * GiB).allowed, true);
});

test('破損、別の専用領域からの移入、リンク、残存ロックでは予約を失わない', t => {
  const { root, job, options } = setup(t);
  const a = job('A'), b = job('B');
  const { generation } = a.started(9 * GiB);
  const file = join(root, 'space.json');
  const original = readFileSync(file, 'utf8');
  assert.throws(() => spaceCommand(options, 'init'));
  const other = setup(t);
  writeFileSync(join(other.root, 'space.json'), original);
  assert.throws(() => other.job('C').requestStart(GiB));
  const linked = root + '-link';
  symlinkSync(root, linked, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => spaceCommand({ ...options, root: linked }, 'check', null, { system: 'windows' }));
  for (const data of ['{}', original.slice(0, -1), original.replace('"active":true', '"active":false')]) {
    writeFileSync(file, data);
    assert.throws(() => b.requestStart(GiB));
    assert.equal(readFileSync(file, 'utf8'), data);
  }
  writeFileSync(file, original);
  writeFileSync(join(root, 'space.lock'), '');
  assert.throws(() => a.requestEnd(generation), { code: 'EEXIST' });
  assert.equal(readFileSync(file, 'utf8'), original);
});

// CLI と同じ標準入出力。テスト用の親ディレクトリと容量センサーだけをプロセス内で渡す。
function cli(options: { root: string }, task: ReturnType<ReturnType<typeof setup>['job']>, command: string, args: object = {}) {
  const program = 'import {runSpace} from "./scripts/lib/space.mjs";await runSpace({root:process.env.TEST_SPACE,measure:()=>({volume:"1",freeBytes:26*1024**3})})';
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, 'space', command, task.dir],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true, env: { ...process.env, TEST_SPACE: options.root } });
  return new Promise<{ exit: number | null; result: ReturnType<typeof response> }>((resolve, reject) => {
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', exit => {
      try { resolve({ exit, result: response(stdout) }); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ ...task.key, ...args }));
  });
}

test('別プロセスの同時要求で一方だけが開始し、応答消失後も照会・再開できる', async t => {
  const { options, job } = setup(t);
  const jobs = [job('One'), job('Two')];
  const start = { system: 'windows', drive: 'C', bytes: 9 * GiB };
  const replies = await Promise.all(jobs.map(j => cli(options, j, 'start', start)));
  const index = replies.findIndex(r => r.exit === 0);
  assert.notEqual(index, -1);
  assert.ok(['busy-or-existing', 'hold'].includes(text(replies[1 - index].result.reason)));
  const { result } = await cli(options, jobs[index], 'status');
  const generation = text(item(result.reservations).generation);
  const key = { drive: 'C', generation };
  assert.equal(fields((await cli(options, jobs[index], 'resume', key)).result.windows).remainingBytes, 17 * GiB);
  assert.equal((await cli(options, jobs[1 - index], 'start', start)).exit, 2);
  assert.ok((await cli(options, jobs[index], 'end', { ...key, stopped: true })).result.released);
  const bad = await cli(options, jobs[1 - index], 'start', { ...start, secret: 'do-not-emit' });
  assert.equal(bad.exit, 1);
  assert.doesNotMatch(JSON.stringify(bad), /do-not-emit/);
});

test('共通スクリプトは実引数が欠ければ固定エラーで終了する', () => {
  const entry = fileURLToPath(new URL('../scripts/space.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [entry, 'start'], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 1);
  assert.equal(response(run.stdout).allowed, false);
  assert.equal(run.stderr, '');
});

test('Windows の実入口で開始・直前の再計測・終了を行い、保留中は生成しない',
  { skip: process.platform !== 'win32' }, t => {
    const home = ledgerDirectory(t, 'space-home-');
    mkdirSync(join(home, 'AppData', 'Local'), { recursive: true });
    const { job } = setup(t);
    const { key, dir } = job('Entry');
    // 子だけに架空のホームと空き容量を与える。実行用コマンドには上書き引数を設けない。
    const preload = [
      'import os from "node:os"; import child from "node:child_process";',
      'import {syncBuiltinESMExports} from "node:module";',
      'os.homedir = () => process.env.TEST_HOME;',
      'child.execFileSync = (path, args, options) => { if(args.at(-1)!=="Measure" || process.env.TEST_FREE==="missing") throw Error();',
      'if (JSON.parse(Buffer.from(options.input,"base64")).memory) {',
      '  if (process.env.TEST_FAULT==="timeout") throw Object.assign(Error(),{code:"ETIMEDOUT"});',
      '  const freeBytes=process.env.TEST_FAULT==="partial" ? undefined : Number(process.env.TEST_FREE);',
      '  return Buffer.from(JSON.stringify({freeBytes,memory:JSON.parse(process.env.TEST_MEMORY)}));',
      '}',
      'return Buffer.from(process.env.TEST_FREE); };',
      'syncBuiltinESMExports();',
    ].join('\n');
    const entry = fileURLToPath(new URL('../scripts/space.mjs', import.meta.url));
    const run = (op: string, input: object, free: number | null, exit: number, memory: unknown = null, fault = '') => {
      const args = ['--import', 'data:text/javascript,' + encodeURIComponent(preload), entry, op];
      if (!['init', 'check'].includes(op)) args.push(dir);
      const result = spawnSync(process.execPath, args, { windowsHide: true, encoding: 'utf8',
        env: { ...process.env, USERPROFILE: home, TEST_HOME: home, TEST_MEMORY: JSON.stringify(memory), TEST_FAULT: fault,
          TEST_FREE: free === null ? 'missing' : String(free * GiB) },
        input: Buffer.isBuffer(input) ? input : JSON.stringify(input) });
      assert.equal(result.status, exit, result.stdout + result.stderr);
      return response(result.stdout);
    };
    const unavailable = run('init', {}, null, 1);
    assert.equal(unavailable.reason, 'measurement-unavailable');
    assert.match(text(unavailable.hint), /SpaceScratch\.ps1/);
    assert.equal(fs.existsSync(join(home, 'AppData', 'Local', 'codex-harness-space-v1')), false);
    assert.ok(run('init', {}, 0, 0).initialized);
    const drive = home[0].toUpperCase();
    const check = { system: 'windows', drive };
    const valid = Buffer.from(JSON.stringify({ ...check, observation: 'x' }));
    assert.equal(run('check', valid, 26, 0).allowed, true);
    valid[valid.lastIndexOf('x')] = 0xff;
    assert.deepEqual(run('check', valid, 26, 1), { allowed: false, lightAllowed: true, reason: 'unverified' });
    const low = run('check', check, 4, 2);
    assert.equal(low.lightAllowed, true);
    assert.equal(low.reason, 'recover');
    const generation = text(run('start', { ...check, ...key, bytes: GiB }, 26, 0).generation);
    const request = { ...key, generation, drive };
    assert.equal(run('before', request, 10, 2).reason, 'hold');
    assert.equal(run('generate', { ...request, size: 32 }, 5, 2).reason, 'recover');
    assert.equal(item(run('status', key, 0, 0).reservations).scratch, undefined);
    assert.equal(fields(fields(run('end', { ...request, stopped: true }, 4, 0).after).windows).level, 'recover');
    const next = run('start', { ...check, ...key, bytes: GiB }, 26, 0);
    assert.equal(fields(run('check', check, null, 2).windows).reservedBytes, GiB);
    const stopped = { ...request, stopped: true, generation: text(next.generation) };
    assert.equal(fields(fields(run('end', stopped, null, 0).after).windows).level, 'unknown');
    assert.equal(run('end', stopped, null, 1).allowed, false);
    assert.equal(run('check', check, 26, 0).active, 0);

    const plan = { ...check, ...key, bytes: GiB, memoryBytes: 2 * GiB };
    const sample = { availableBytes: 3 * GiB, committedBytes: 5 * GiB, commitLimitBytes: 8 * GiB,
      pageFileBytes: 2 * GiB, pageFileUsedBytes: GiB };
    assert.equal(run('start', plan, 26, 2).reason, 'memory-unknown');
    for (const fault of ['timeout', 'partial']) {
      const diskOnly = run('check', check, 26, 0, sample, fault);
      assert.equal(fields(diskOnly.windows).freeBytes, 26 * GiB);
      assert.equal(fields(diskOnly.memory).reason, 'memory-unknown');
      assert.equal(run('start', plan, 26, 2, sample, fault).reason, 'memory-unknown');
    }
    assert.equal(run('check', check, 4, 2, sample, 'timeout').reason, 'recover');
    assert.equal(run('start', plan, null, 2).reason, 'unknown');
    const memoryLease = { ...key, drive, generation: text(run('start', plan, 26, 0, sample).generation) };
    assert.equal(fields(run('check', check, 26, 0, sample).memory).reservedBytes, 2 * GiB);
    const held = run('resume', memoryLease, 26, 2, sample, 'timeout');
    assert.equal(held.reason, 'memory-unknown');
    assert.equal(fields(held.windows).remainingBytes, 25 * GiB);
    assert.equal(run('resume', memoryLease, 26, 2, { ...sample, availableBytes: GiB }).reason, 'physical-memory');
    assert.equal(run('before', memoryLease, 26, 2, { ...sample, committedBytes: 6 * GiB }).reason, 'commit-limit');
    assert.equal(run('before', memoryLease, 26, 0, sample).generation, memoryLease.generation);
    assert.equal(run('generate', { ...memoryLease, size: 32 }, 26, 2).reason, 'memory-unknown');
    assert.equal(item(run('status', key, 0, 0).reservations, -1).scratch, undefined);
    const ended = run('end', { ...memoryLease, stopped: true }, 26, 0, sample, 'timeout');
    assert.ok(ended.released);
    assert.equal(fields(fields(ended.after).memory).reason, 'memory-unknown');
    assert.equal(fields(fields(ended.after).windows).freeBytes, 26 * GiB);
    const last = run('start', plan, 26, 0, sample);
    const missing = run('end', { ...key, drive, generation: text(last.generation), stopped: true }, null, 0);
    assert.ok(missing.released);
    assert.equal(fields(fields(missing.after).windows).level, 'unknown');
  });
