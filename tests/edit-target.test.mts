import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { editSnapshot, sha256 } from '../scripts/lib/target.mjs';
import { ledgerDirectory } from './helpers/ledger-directory.mts';
import { fix, fixture, parent } from './helpers/edit-fixture.mts';

test('追跡ファイルの外部変換は比較前に保留し、無関係な設定では止めない', t => {
  const { git, put, start, check, collect, target } = fixture(t);
  git('config', '--local', 'filter.sample.clean', 'git stripspace');
  assert.ok(target().history);
  start(parent);
  const ticket = check(parent);
  put('.gitattributes', 'a filter=sample\n');
  put('a', 'base  ');
  assert.throws(() => collect(ticket), /external Git filter/);
  assert.throws(target, /external Git filter/);
  const next = fixture(t);
  next.git('config', '--local', 'filter.sample.process', 'git stripspace');
  next.put('.gitattributes', 'src/* filter=sample\n');
  assert.throws(() => next.start(parent), /external Git filter/);
});

test('親に変換設定がなくても子の外部変換を起動する前に保留する', t => {
  const { root, git, put } = fixture(t);
  git('init', '-q', '--template=', 'child');
  const child = (...args: string[]) => git('-C', 'child', ...args);
  put('child/.gitattributes', 'a filter=sample\n');
  put('child/a', 'old');
  child('add', '.gitattributes', 'a');
  child('commit', '-qm', 'initial');
  git('add', 'child');
  git('commit', '-qm', 'gitlink');
  const base = git('rev-parse', 'HEAD');
  assert.throws(() => editSnapshot(root, base), /unsupported Git submodule/);
  child('config', '--local', 'filter.sample.clean', 'echo called > marker && git stripspace');
  put('child/a', 'new');
  assert.throws(() => editSnapshot(root, base), /unsupported Git submodule/);
  assert.equal(existsSync(join(root, 'child', 'marker')), false);
});

test('途中追加を打ち消す削除も予約と固定範囲が必要。commit 後は別パスを予約できる', t => {
  const { git, put, start, check, collect, target } = fixture(t);
  start(parent);
  const ticket = check(parent);
  put('src/new', 'added');
  git('add', 'src/new');
  collect(ticket);
  git('commit', '-qm', 'add');
  start(fix);
  const next = check(fix);
  git('rm', '-q', 'src/new');
  collect(next);
  assert.throws(() => target(['a']), /ownership/);
  assert.ok(target(['src/new']).history);
  git('commit', '-qm', 'restore');
  const other = { ...fix, id: 'other', progress: sha256('other'), writes: ['a'] };
  start(other);
  collect(check(other));
  assert.ok(target(['a']).history);
});

test('当初と同じ index でも予約前と範囲外の相殺を見逃さない', t => {
  for (const before of [true, false]) {
    const { git, put, start, check, collect, target } = fixture(t);
    const request = { ...parent, writes: ['a'] };
    if (!before) start(request);
    const ticket = before ? null : check(request);
    put('src/new', 'hidden');
    git('add', 'src/new');
    git('commit', '-qm', 'unreserved');
    git('rm', '-q', 'src/new');
    if (before) {
      assert.throws(() => start(parent), /ownership/);
      assert.throws(() => target(['src/new']), /ownership/);
    } else {
      assert.ok(ticket);
      assert.throws(() => collect(ticket), /ownership/);
    }
  }
});

test('必要なパスと基準 SHA はそれぞれ固定時に照合する', t => {
  const { base, git, put, start, check, collect, target } = fixture(t);
  start(parent);
  const ticket = check(parent, ['a', 'src/new']);
  put('a', 'changed');
  put('src/new', 'added');
  git('add', 'a', 'src/new');
  collect(ticket);
  git('commit', '-qm', 'first');
  const head = git('rev-parse', 'HEAD');
  const scope = ['a', 'src'];

  assert.equal(target(scope, base).base, base);
  assert.throws(() => target(['src'], base), /ownership/);
  assert.throws(() => target(scope, head), /ownership/);
});

test('Git の大小だけの改名は両側を明示する。別綴りの許可に拡張しない', t => {
  const { git, start, check, collect, target } = fixture(t);
  const request = { ...parent, writes: ['a', 'A'] };
  start(request);
  const ticket = check(request);
  git('mv', 'a', 'A');
  collect(ticket);
  assert.ok(target(['a', 'A']).history);
  const single = { ...fix, writes: ['src/b'] };
  start(single);
  assert.throws(() => check(single, ['src/B']), /ownership/);
  const next = check(single);
  git('mv', 'src/b', 'src/B');
  assert.throws(() => collect(next), /ownership/);
});

test('ファイルを同名のディレクトリに置換したら削除の commit 後は子だけで固定できる', t => {
  const { root, git, start, check, collect, target } = fixture(t);
  start(parent);
  const ticket = check(parent, ['a', 'a/child']);
  git('rm', 'a');
  mkdirSync(join(root, 'a'));
  writeFileSync(join(root, 'a/child'), 'new');
  git('add', 'a/child');
  collect(ticket);
  assert.throws(() => target(['a/child']), /ownership/);
  assert.ok(target(['a']).history);
  git('commit', '-qm', 'replace');
  assert.ok(target(['a/child']).history);
  assert.throws(() => target(['src']), /ownership/);
});

test('基準更新と改名。旧名の削除を commit 後も追い、更新済みの基準と照合', t => {
  const editRef = 'refs/remotes/origin/main';
  const { root, git, put, start, check, collect, target } = fixture(t, { editRef });
  const origin = ledgerDirectory(t, 'upstream-');
  git('clone', '-q', '--no-hardlinks', root, origin);
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(origin, 'upstream'), 'next');
  writeFileSync(join(origin, 'src/b'), 'upstream');
  git('-C', origin, 'add', 'upstream', 'src/b');
  git('-C', origin, 'commit', '-qm', 'next');
  git('fetch', '-q', 'origin', 'main');
  const base = git('rev-parse', editRef);
  const sync = { ...parent, id: 'sync', task: 'merge', writes: ['upstream', 'src/b'] };
  start(sync);
  const first = check(sync);
  git('merge', '-q', '--ff-only', base);
  collect(first);
  assert.equal(target(['upstream', 'src'], base).base, base);
  start(parent);
  const ticket = check(parent);
  put('src/b', 'text');
  renameSync(join(root, 'a'), join(root, 'src/moved'));
  git('add', '-A');
  collect(ticket);
  assert.throws(() => target(['src', 'upstream'], base), /ownership/);
  git('commit', '-qm', 'rename');
  assert.throws(() => target(['upstream', 'src/moved'], base), /ownership/);
  assert.throws(() => target(['src'], base), /ownership/);
  assert.throws(() => target(['upstream', 'src'], git('rev-parse', 'HEAD')), /ownership/);
  assert.equal(target(['upstream', 'src'], base).base, base);
});
