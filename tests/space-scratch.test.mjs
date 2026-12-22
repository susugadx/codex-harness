import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, linkSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../scripts/lib/target.mjs';
import { finish, readLedger, resumeLedger, reserve, settle } from '../scripts/lib/work.mjs';
import { sample, setup, GiB } from './helpers/space.mjs';

const windows = { skip: process.platform !== 'win32' };

function scratchCli({ home, dir, key, file }) {
  // 独立したホームと模擬値だけを差し替え、検査・削除には実際の排他処理を使う。
  const preload = [
    'import os from "node:os"; import child from "node:child_process";',
    'import {syncBuiltinESMExports} from "node:module";',
    'os.homedir = () => process.env.TEST_HOME;',
    'const run = child.execFileSync;',
    'child.execFileSync = (path,args,options) => args.at(-1)==="Measure" ? Buffer.from("27917287424") : run(path,args,options);',
    'syncBuiltinESMExports();',
  ].join('\n');
  const entry = fileURLToPath(new URL('../scripts/space.mjs', import.meta.url));
  const encode = request => JSON.stringify({ ...key, ...request, drive: file[0].toUpperCase() });
  const run = (operation, request, exit) => {
    const args = ['--import', 'data:text/javascript,' + encodeURIComponent(preload), entry, operation, dir];
    const result = spawnSync(process.execPath, args, { windowsHide: true, encoding: 'utf8',
      env: { ...process.env, USERPROFILE: home, TEST_HOME: home }, input: encode(request) });
    assert.equal(result.status, exit, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  return { run, encode };
}

test('旧4経路でも整理にはレビューと先端、検査、所見処置を求める', t => {
  const { call, request, file } = sample(t, 'four-source');
  const { reviews, ...legacy } = request.evidence;
  assert.equal(finish(legacy).status, '技術完了・受け入れ待ち');
  assert.equal(finish(request.evidence).status, '技術完了・受け入れ待ち');
  for (const evidence of [legacy, { ...request.evidence, tests: [] },
    { ...request.evidence, findingDispositions: undefined },
    { ...request.evidence, reviews: { ...reviews, head: '3'.repeat(40) } }]) {
    for (const op of ['plan', 'apply'])
      assert.throws(() => call(op, { ...request, evidence }), { code: 'EVIDENCE_REQUIRED' });
  }
  assert.equal(readFileSync(file).length, 256);
});

test('実CLIで旧4経路の証拠と台帳参照を照合し、計画後の台帳変更を拒む', windows, t => {
  const data = sample(t, 'four-source');
  const { request, file, dir } = data;
  const { run } = scratchCli(data);
  const { work, ...rest } = request.evidence;
  const workDigest = sha256(JSON.stringify(work));
  const ref = { ...request, evidence: { ...rest, workDigest } };
  const { plan } = run('plan', ref, 0);
  assert.match(plan, /^[a-f0-9]{64}$/);
  assert.ok(run('plan', request, 0).plan);
  for (const evidence of [rest, { ...rest, work, workDigest }, { ...rest, workDigest: '0'.repeat(64) },
    { ...rest, workDigest, reviews: undefined }]) {
    assert.equal(run('plan', { ...request, evidence }, 1).reason, 'evidence-required');
    assert.equal(run('apply', { ...request, evidence, approval: plan }, 1).reason, 'evidence-required');
  }
  resumeLedger(dir, 'Sample', current => {
    reserve(current, { id: 'extra', task: 'extra', role: 'parent', agent: 'lead' }, 4);
    settle(current, 'extra', 'completed', 5);
    return current;
  });
  for (const old of [request, ref])
    assert.equal(run('apply', { ...old, approval: plan }, 1).reason, 'evidence-required');
  const workAfter = readLedger(dir);
  const updated = { ...ref, evidence: { ...rest, workDigest: sha256(JSON.stringify(workAfter)) } };
  const next = run('plan', updated, 0);
  assert.notEqual(next.plan, plan);
  assert.equal(run('apply', { ...updated, approval: plan }, 1).allowed, false);
  assert.equal(readFileSync(file).length, 256);
  assert.ok(run('apply', { ...updated, approval: next.plan }, 0).removed);
});

test('実CLIは承認を含む2 MiBちょうどを許可し、1バイト超過と台帳再送による超過を保留する', windows, t => {
  const data = sample(t);
  const { run, encode } = scratchCli(data);
  const { work, ...rest } = data.request.evidence;
  const ref = { ...data.request, evidence: { ...rest, workDigest: sha256(JSON.stringify(work)) } };
  const approval = '0'.repeat(64);
  const size = 2 * 1024 ** 2;
  const ci = rest.reviews.ci;
  ci.evidence += 'x'.repeat(size - Buffer.byteLength(encode({ ...ref, approval })));
  assert.equal(Buffer.byteLength(encode({ ...ref, approval })), size);
  assert.equal(run('plan', data.request, 1).reason, 'input-limit');
  ci.evidence += 'x';
  assert.equal(run('plan', ref, 1).reason, 'input-limit');
  assert.equal(run('apply', { ...ref, approval }, 1).reason, 'input-limit');
  assert.ok(existsSync(data.file));
  ci.evidence = ci.evidence.slice(0, -1);
  const { plan } = run('plan', ref, 0);
  assert.ok(run('apply', { ...ref, approval: plan }, 0).removed);
  assert.ok(!existsSync(data.file));
});

test('生成元と用途を固定し、任意のパスや二重生成・解放前の整理を拒む', t => {
  const { job, root } = setup(t);
  const { start, call } = job('Generator');
  const { generation } = start(1024);
  const args = { drive: 'C', generation, size: 128 };
  for (const invalid of [{ path: '../unknown' }, { purpose: 'db' }, { size: 1025 }, { size: -1 }])
    assert.throws(() => call('generate', { ...args, ...invalid }));
  const { generated } = call('generate', args);
  assert.throws(() => call('generate', args));
  assert.throws(() => call('plan', { drive: 'C', generation }));
  assert.equal(readFileSync(join(root, generated)).length, 128);
  assert.equal(call('status').reservations[0].scratch.purpose, 'synthetic-input');
});

test('技術完了の不足、別の台帳、個別確認の欠落、ハードリンクでは残す', t => {
  const { call, job, request, file } = sample(t);
  for (const key of Object.keys(request.confirmation)) {
    const copy = structuredClone(request);
    delete copy.confirmation[key];
    assert.throws(() => call('plan', copy));
  }
  assert.throws(() => call('plan', { ...request, evidence: { ...request.evidence, tests: [] } }));
  assert.throws(() => job('Sample', 'Duplicate').call('plan', request));
  linkSync(file, file + '.other');
  assert.throws(() => call('plan', request));
  assert.equal(readFileSync(file).length, 256);
});

test('Windows で候補のまま保持し、承認した一件だけを整理して実測差を返す', windows, t => {
  const { call, file, request, volume, options } = sample(t);
  const other = file + '.unregistered';
  writeFileSync(other, 'keep');
  const { plan } = call('plan', request);
  assert.match(plan, /^[a-f0-9]{64}$/);
  const normal = options.measure;
  options.measure = () => ({ volume, freeBytes: null });
  assert.throws(() => call('plan', request));
  assert.throws(() => call('apply', { ...request, approval: plan }));
  assert.equal(call('status').reservations[0].scratch.phase, 'ready');
  options.measure = normal;
  assert.throws(() => call('apply', { ...request, approval: '0'.repeat(64) }));
  assert.throws(() => call('apply', { ...request, approval: plan,
    confirmation: { ...request.confirmation, checked: 'f'.repeat(64) } }));
  assert.ok(existsSync(file));
  let n = 0;
  options.measure = () => ({ volume, freeBytes: 26 * GiB + n++ * 19 });
  assert.equal(call('apply', { ...request, approval: plan }).deltaBytes, 19);
  assert.ok(!existsSync(file));
  assert.equal(readFileSync(other, 'utf8'), 'keep');
  assert.throws(() => call('apply', { ...request, approval: plan }));
});

test('計画後に同一内容の別実体に差し替えても削除しない', windows, t => {
  const { call, file, request } = sample(t);
  const { plan } = call('plan', request);
  const bytes = readFileSync(file);
  renameSync(file, file + '.original');
  writeFileSync(file, bytes);
  assert.throws(() => call('apply', { ...request, approval: plan }));
  assert.deepEqual(readFileSync(file), bytes);
});

test('利用中のファイルと追加のデータストリームを含む対象を残す', windows, t => {
  const { call, file, request } = sample(t);
  const fd = openSync(file, 'r');
  try { assert.throws(() => call('plan', request)); }
  finally { closeSync(fd); }
  const { plan } = call('plan', request);
  writeFileSync(file + ':notes', 'keep');
  assert.throws(() => call('apply', { ...request, approval: plan }));
  assert.equal(readFileSync(file + ':notes', 'utf8'), 'keep');
});

test('承認後の内容変更では削除処理を保留し、元に戻しても承認を再利用しない', windows, t => {
  const { call, file, request } = sample(t);
  const { plan } = call('plan', request);
  const bytes = readFileSync(file);
  writeFileSync(file, Buffer.alloc(256));
  assert.throws(() => call('apply', { ...request, approval: plan }));
  assert.equal(call('status').reservations[0].scratch.phase, 'deleting');
  writeFileSync(file, bytes);
  assert.throws(() => call('apply', { ...request, approval: plan }));
  assert.ok(existsSync(file));
});
