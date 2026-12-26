import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { publishCheckStatus, readCheckStatus } from '../scripts/lib/check-status.mts';

const run = { workId: 'Example', attempt: 'trial', owner: 'parent', generation: 'first', targetId: 'a'.repeat(64) };
const progress = { phase: 'test', state: 'passed' } as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'observe-'));
  t.after(() => rmSync(root, { recursive: true }));
  return root;
}

test('最後の観測を今回の成功に転用せず、別の試行・版・担当・実行回を識別する', t => {
  const root = fixture(t);
  assert.deepEqual(readCheckStatus(root, run), { status: 'missing' });
  publishCheckStatus(root, run, progress);
  const seen = readCheckStatus(root, run);
  assert.equal(seen.status, 'observed');
  assert.deepEqual(seen.last, { ...run, ...progress, updatedAt: seen.last.updatedAt });
  assert.ok(seen.last.updatedAt > 0);
  for (const [change, status] of [
    [{ workId: 'Elsewhere' }, 'unknown'], [{ attempt: 'retry' }, 'other-attempt'],
    [{ targetId: 'b'.repeat(64) }, 'other-target'], [{ owner: 'next' }, 'other-owner'],
    [{ generation: 'second' }, 'other-generation'],
  ] as const) assert.deepEqual(readCheckStatus(root, { ...run, ...change }), { status });
  publishCheckStatus(root, run, { phase: 'review', state: 'held', reason: 'memory' });
  assert.equal(JSON.parse(readFileSync(join(root, 'check-status.json'), 'utf8')).reason, 'memory');
  const pending = join(root, 'check-status.pending');
  writeFileSync(pending, '{');
  assert.deepEqual(readCheckStatus(root, run), { status: 'updating' });
  assert.throws(() => publishCheckStatus(root, run, progress));
  assert.equal(readFileSync(pending, 'utf8'), '{');
});

test('不完全・不明な入力と複数リンクを観測として採用しない', t => {
  const root = fixture(t);
  const file = join(root, 'check-status.json');
  const row = { ...run, ...progress, updatedAt: Date.now() };
  for (const value of ['{', ' '.repeat(4097), JSON.stringify({ ...row, state: 'ok' }),
    JSON.stringify({ ...row, raw: 'example' }), JSON.stringify({ ...row, updatedAt: -1 })]) {
    writeFileSync(file, value);
    assert.deepEqual(readCheckStatus(root, run), { status: 'unknown' });
  }
  assert.throws(() => publishCheckStatus(root, run, { ...progress, reason: '../example' }));
  writeFileSync(file, JSON.stringify(row));
  linkSync(file, join(root, 'linked'));
  assert.deepEqual(readCheckStatus(root, run), { status: 'unknown' });
  assert.throws(() => publishCheckStatus(root, run, progress));
});

test('別プロセスからの同時照会は索引・親・予約のロックを取らず、解除もしない', async t => {
  const root = fixture(t);
  mkdirSync(join(root, '.git'));
  const locks = ['.git/index.lock', 'parent.lock', 'space.lock'];
  for (const file of locks) writeFileSync(join(root, file), 'held', { flag: 'wx' });
  publishCheckStatus(root, run, { phase: 'freeze', state: 'running' });
  const moduleUrl = new URL('../scripts/lib/check-status.mts', import.meta.url).href;
  const code = `import { readCheckStatus } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(readCheckStatus(process.cwd(), ${JSON.stringify(run)})))`;
  const read = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { cwd: root });
  const readers = await Promise.all([read(), read()]);
  for (const reader of readers) {
    const result = JSON.parse(reader.stdout);
    assert.equal(result.status, 'observed');
    assert.equal(result.last.phase, 'freeze');
  }
  publishCheckStatus(root, run, progress);
  for (const file of locks) assert.equal(readFileSync(join(root, file), 'utf8'), 'held');
  assert.deepEqual(readdirSync(root).sort(), ['.git', 'check-status.json', 'parent.lock', 'space.lock']);
});
