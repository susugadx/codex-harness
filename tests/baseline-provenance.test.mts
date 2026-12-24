import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gitExe } from '../scripts/lib/target.mjs';

const script = fileURLToPath(new URL('../scripts/check-baseline-provenance.mjs', import.meta.url));

test('baseline provenance compares committed declared paths and distinguishes unavailable history', t => {
  const temporary = path.resolve(tmpdir());
  const root = mkdtempSync(path.join(temporary, 'harness-provenance-'));
  t.after(() => {
    assert.equal(path.dirname(root), temporary);
    assert.match(path.basename(root), /^harness-provenance-/);
    rmSync(root, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  const git = (...args: string[]) => execFileSync(gitExe, args, { cwd: root, env, encoding: 'utf8' }).trim();
  const put = (name: string, text: string) => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const commit = (message: string) => {
    git('add', '--all');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const check = (target: string, extraEnv: NodeJS.ProcessEnv = {}) => {
    const run = spawnSync(process.execPath, [script, target], { cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8' });
    assert.equal(run.error, undefined);
    const reply: unknown = JSON.parse(run.stdout);
    assert.ok(reply !== null && typeof reply === 'object' && 'status' in reply);
    return [run.status, reply] as const;
  };
  const file = 'skills/sample/references/example.md';
  git('init', '-q', '--object-format=sha1', '--template=');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Fixture');
  git('config', 'core.autocrlf', 'false');
  put(file, 'baseline\n');
  const baseline = commit('baseline');
  const manifest = {
    schemaVersion: 1,
    origins: { harnessBaseline: { revision: baseline }, harnessRelease: { revision: null } },
    artifacts: [
      { sourceRoot: 'skills/sample', origin: 'harnessBaseline', files: ['references/example.md'] },
      { sourceRoot: 'skills/edited', origin: 'harnessRelease', files: ['SKILL.md'] },
    ],
  };
  const saveManifest = () => put('distribution/manifest.json', '\uFEFF' + JSON.stringify(manifest));
  saveManifest();
  put('skills/edited/SKILL.md', 'expected release change');
  const normal = commit('normal');
  put(file, 'changed\n');
  const [matchedExit, matched] = check(normal, { GIT_DIR: path.join(root, 'missing') });
  assert.ok('checkedFiles' in matched && 'differences' in matched);
  assert.deepEqual([matchedExit, matched.status, matched.checkedFiles, matched.differences], [0, 'matched', 1, []]);

  const changed = commit('changed');
  const [mismatchExit, mismatch] = check(changed);
  assert.ok('differences' in mismatch);
  assert.deepEqual([mismatchExit, mismatch.status, mismatch.differences], [1, 'mismatch', [file]]);

  manifest.artifacts.shift();
  saveManifest();
  const [separateOriginExit, separateOrigin] = check(commit('other origin only'));
  assert.ok('checkedFiles' in separateOrigin);
  assert.deepEqual([separateOriginExit, separateOrigin.status, separateOrigin.checkedFiles], [0, 'matched', 0]);

  const artifacts = manifest.artifacts;
  manifest.artifacts = [];
  saveManifest();
  assert.deepEqual(check(commit('empty inventory')), [2, { status: 'unverified' }]);

  manifest.artifacts = artifacts;
  manifest.artifacts[0].origin = 'undefined-origin';
  saveManifest();
  assert.deepEqual(check(commit('undefined origin')), [2, { status: 'unverified' }]);

  manifest.artifacts[0].origin = 'harnessRelease';
  const { sourceRoot, origin } = manifest.artifacts[0];
  put('distribution/manifest.json', '\uFEFF' + JSON.stringify({ ...manifest, artifacts: [{ sourceRoot, origin }] }));
  assert.deepEqual(check(commit('missing release file list')), [2, { status: 'unverified' }]);

  manifest.origins.harnessBaseline.revision = '1'.repeat(40);
  saveManifest();
  assert.deepEqual(check(commit('unavailable')), [2, { status: 'unverified' }]);

  git('update-index', '--add', '--cacheinfo', '160000,' + baseline + ',skills/sample/linked.md');
  git('commit', '-qm', 'gitlink at a declared path');
  manifest.origins.harnessBaseline.revision = git('rev-parse', 'HEAD');
  manifest.artifacts.push({ sourceRoot: 'skills/sample', origin: 'harnessBaseline', files: ['linked.md'] });
  saveManifest();
  git('add', '--', 'distribution/manifest.json');
  git('commit', '-qm', 'declare the same gitlink');
  const [gitlinkExit, gitlink] = check(git('rev-parse', 'HEAD'));
  assert.ok('differences' in gitlink);
  assert.deepEqual([gitlinkExit, gitlink.status, gitlink.differences], [1, 'mismatch', ['skills/sample/linked.md']]);

  const blob = git('rev-parse', baseline + ':' + file);
  assert.match(blob, /^[0-9a-f]{40}$/);
  unlinkSync(path.join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  assert.deepEqual(check(normal), [2, { status: 'unverified' }]);
});
