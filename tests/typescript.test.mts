import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';

function fixture(t: TestContext, include = ['scripts/**/*.mts', 'tests/**/*.mts']) {
  const temporary = resolve(tmpdir());
  const cwd = mkdtempSync(join(temporary, 'harness-types-'));
  t.after(() => {
    assert.equal(dirname(cwd), temporary);
    assert.match(basename(cwd), /^harness-types-/);
    rmSync(cwd, { recursive: true, force: true });
  });
  const put = (name: string, text: string) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  };
  put('tsconfig.json', JSON.stringify({
    extends: resolve(import.meta.dirname, '../tsconfig.json'),
    compilerOptions: { types: [], lib: ['es5'] },
    include,
  }));
  const check = (expected: RegExp | null, ...args: string[]) => {
    const script = resolve(import.meta.dirname, '../scripts/check-types.mts');
    const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, expected ? 1 : 0, result.stderr);
    if (expected) assert.match(result.stderr, expected);
    return result.stderr;
  };
  return { cwd, put, check };
}

test('本体だけを生成し、欠落・ずれ・生成元の消失を検出する', t => {
  const { cwd, put, check } = fixture(t);
  const output = join(cwd, 'scripts/lib/data.mjs');
  put('scripts/lib/data.mts', 'export const data: number = 42;');
  put('tests/data.test.mts', "import { data } from '../scripts/lib/data.mjs';");
  check(/欠落.*scripts\/lib\/data\.mjs/);
  assert.equal(existsSync(output), false);
  check(null, '--write');
  assert.equal(existsSync(join(cwd, 'tests/data.test.mjs')), false);
  const generated = readFileSync(output, 'utf8');
  assert.match(generated, /export const data = 42;/);
  check(null);
  put('scripts/lib/data.mjs', generated.replace('42', '43'));
  check(/不一致/);
  assert.match(readFileSync(output, 'utf8'), /43/);
  check(null, '--write');
  assert.equal(readFileSync(output, 'utf8'), generated);
  unlinkSync(join(cwd, 'scripts/lib/data.mts'));
  check(/生成元がありません/);
});

test('手書きの本体を上書きせず、テストの同名併存も拒否する', t => {
  const { cwd, put, check } = fixture(t);
  const original = '// Generated from survey\nexport const data = 1;';
  put('scripts/data.mjs', original);
  put('scripts/data.mts', 'export const data = 2;');
  put('tests/data.test.mts', "import { data } from '../scripts/data.mjs';");
  check(/手書き.*scripts\/data\.mjs/, '--write');
  assert.equal(readFileSync(join(cwd, 'scripts/data.mjs'), 'utf8'), original);
  unlinkSync(join(cwd, 'scripts/data.mjs'));
  put('tests/data.test.mjs', '');
  check(/同名.*tests\/data\.test\.mjs/, '--write');
  assert.equal(existsSync(join(cwd, 'scripts/data.mjs')), false);
});

test('生成元の表示がない孤立した JS も本体・テスト・補助で検出する', t => {
  const { cwd, put, check } = fixture(t);
  put('scripts/data.mts', 'export const data = 1;');
  for (const file of ['scripts/lib/old.mjs', 'tests/old.test.mjs', 'tests/helpers/old.js',
    'scripts/old.cjs', 'scripts/.generated/old.mjs']) {
    put(file, '// old');
    const diagnostics = check(/生成元がありません/, '--write');
    assert.ok(diagnostics.includes(file), diagnostics);
    assert.equal(readFileSync(join(cwd, file), 'utf8'), '// old');
    assert.equal(existsSync(join(cwd, 'scripts/data.mjs')), false);
    unlinkSync(join(cwd, file));
  }
  check(null, '--write');
  check(null);
});

test('テストと補助を型検査対象から外すと生成を止める', t => {
  const { cwd, put, check } = fixture(t, ['scripts/**/*.mts']);
  put('scripts/data.mts', 'export const data = 1;');
  put('tests/data.test.mts', '');
  put('tests/helpers/data.mts', '');
  const diagnostics = check(/型検査の対象外/, '--write');
  assert.match(diagnostics, /tests\/data\.test\.mts/);
  assert.match(diagnostics, /tests\/helpers\/data\.mts/);
  assert.equal(existsSync(join(cwd, 'scripts/data.mjs')), false);
});

test('別の正本の生成物やハードリンクを上書きしない', t => {
  const { cwd, put, check } = fixture(t);
  const output = join(cwd, 'scripts/data.mjs');
  put('scripts/data.mts', 'export const value = 1;');
  check(null, '--write');
  const generated = readFileSync(output, 'utf8');
  const other = generated.replace('scripts/data.mts', 'scripts/other.mts');
  put('scripts/data.mjs', other);
  check(/生成元が異なる/, '--write');
  assert.equal(readFileSync(output, 'utf8'), other);
  put('scripts/data.mjs', generated);
  put('scripts/data.mts', 'export const value = 2;');
  linkSync(output, join(cwd, 'copy'));
  check(/通常ファイル/, '--write');
  assert.equal(readFileSync(output, 'utf8'), generated);
});

test('本体・テスト・補助の暗黙の any をすべて検出し、型エラー時は生成しない', t => {
  const { cwd, put, check } = fixture(t);
  const files = ['scripts/index.mts', 'tests/demo.test.mts', 'tests/helpers/data.mts'];
  for (const file of files) put(file, 'export function f(x) { return x }');
  const diagnostics = check(/TS7006/, '--write');
  assert.equal(diagnostics.match(/TS7006/g)?.length, files.length, diagnostics);
  assert.equal(existsSync(join(cwd, 'scripts/index.mjs')), false);
});
