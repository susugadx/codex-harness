import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  advisor, fixture, get, investigator, policy, put, qa, readRelease, readState, rejected, repository, reviewer,
  roleText, run, skill, snapshot, stateFile, succeeded, windows, worker,
} from './helpers/distribution.mts';

test('two-role installation upgrades to five and restores exact previous bytes', (t) => {
  const f = fixture(t);
  f.manifest.version = '0.2.0';
  f.save();
  const old = roleText('harness-qa').replaceAll('\n', '\r\n');
  put(f.destination, qa, old);
  succeeded(run(f, ['-Mode', 'Apply']));
  const release = readRelease();
  f.manifest.version = release.version;
  for (const role of release.artifacts.filter(a => a.kind === 'role')) {
    if (!f.manifest.artifacts.some(a => a.id === role.id)) {
      f.manifest.artifacts.push({ ...role, origin: 'internal' });
    }
    const file = path.join(role.sourceRoot, role.files[0]);
    put(f.source, file, get(repository, file));
  }
  f.save();
  put(f.destination, worker, 'manual');
  const before = snapshot(f.destination);
  rejected(run(f, ['-Mode', 'Apply']), 'Conflict');
  assert.deepEqual(snapshot(f.destination), before);
  rmSync(path.join(f.destination, worker));
  const plan = succeeded(run(f));
  assert.ok(typeof plan.planDigest === 'string');
  assert.equal(succeeded(run(f, ['-Mode', 'Apply', '-ExpectedPlanDigest', plan.planDigest])).writes, 5);
  assert.deepEqual(succeeded(run(f, ['-Mode', 'Verify'])).roleFiles?.sort(), [advisor, investigator, qa, reviewer, worker]);
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).writes, 5);
  assert.equal(get(f.destination, qa), old);
  assert.equal(get(f.destination, reviewer), roleText('harness-reviewer'));
  for (const file of [worker, investigator, advisor]) assert.equal(existsSync(path.join(f.destination, file)), false);
});

test('initial conflicts permit zero writes and Apply checks prior plan digest for source and destination drift', (t) => {
  const f = fixture(t);
  put(f.destination, reviewer, 'manual new content');
  const before = snapshot(f.destination);
  const blocked = run(f, ['-Mode', 'Apply']);
  rejected(blocked, 'Conflict');
  assert.equal(blocked.files?.find(({ path }) => path === reviewer)?.reason, 'unmanaged-content-at-destination');
  assert.deepEqual(snapshot(f.destination), before);
  rmSync(path.join(f.destination, reviewer));

  const plan = succeeded(run(f));
  assert.ok(typeof plan.planDigest === 'string');
  put(f.source, 'policy/windows/AGENTS.md', 'updated source\n');
  rejected(run(f, ['-Mode', 'Apply', '-ExpectedPlanDigest', plan.planDigest]), 'PlanChanged');
  const refreshed = succeeded(run(f));
  assert.ok(typeof refreshed.planDigest === 'string');
  put(f.destination, policy, 'updated source\r\n');
  rejected(run(f, ['-Mode', 'Apply', '-ExpectedPlanDigest', refreshed.planDigest]), 'PlanChanged');
  assert.equal(existsSync(path.join(f.destination, stateFile)), false);
  assert.equal(existsSync(path.join(f.destination, qa)), false);
});

test('UTF-8 line endings preserve existing bytes and unlisted or malformed text uses byte comparison', (t) => {
  const f = fixture(t);
  const original = '規約\r\n既定\r\n';
  put(f.destination, policy, original);
  const plan = succeeded(run(f, ['-Scope', 'Policy']));
  assert.ok(plan.files);
  assert.equal(plan.files[0].status, 'Adopt');
  assert.equal(plan.files[0].equivalentLineEndings, true);
  assert.equal(succeeded(run(f, ['-Scope', 'Policy', '-Mode', 'Apply'])).writes, 0);
  succeeded(run(f, ['-Scope', 'Policy', '-Mode', 'Verify']));
  assert.equal(get(f.destination, policy), original);
  put(f.destination, policy, '規約\n既定\n');
  const verify = run(f, ['-Scope', 'Policy', '-Mode', 'Verify']);
  rejected(verify, 'Conflict');
  assert.equal(verify.files?.[0]?.reason, 'destination-changed-since-apply');

  const skillArtifact = f.manifest.artifacts.find(({ kind }) => kind === 'skill');
  assert.ok(skillArtifact);
  skillArtifact.files.push('reference.md.backup', 'invalid.md');
  f.save();
  put(f.source, 'skills/example-skill/reference.md.backup', 'lines\n');
  put(f.destination, '.agents/skills/example-skill/reference.md.backup', 'lines\r\n');
  put(f.source, 'skills/example-skill/invalid.md', Buffer.from([0xff, 0x0a]));
  put(f.destination, '.agents/skills/example-skill/invalid.md', Buffer.from([0xff, 0x0d, 0x0a]));
  const conflict = run(f, ['-Scope', 'Skills']);
  rejected(conflict, 'Conflict');
  assert.ok(conflict.files);
  const differences = conflict.files.filter(({ status }) => status === 'Conflict');
  assert.equal(differences.length, 2);
  assert.ok(differences.every(({ equivalentLineEndings }) => !equivalentLineEndings));
});

test('consecutive updates and reverse restores retain byte history and removed manifest entries', (t) => {
  const f = fixture(t);
  const original = '規約\r\n既定\r\n';
  put(f.destination, policy, original);
  put(f.destination, '.codex/agents/local-role.toml', 'outside the manifest');
  succeeded(run(f, ['-Mode', 'Apply']));
  f.manifest.version = '0.1.1';
  f.manifest.artifacts = f.manifest.artifacts.filter(({ id }) => id !== 'harness-reviewer');
  f.save();
  put(f.source, 'policy/windows/AGENTS.md', 'v2\n');
  put(f.source, 'agents/harness-qa.toml', 'v2\n');
  assert.equal(succeeded(run(f, ['-Mode', 'Apply'])).writes, 2);
  assert.equal(get(f.destination, reviewer), roleText('harness-reviewer'));
  f.manifest.version = '0.1.2';
  f.save();
  put(f.source, 'policy/windows/AGENTS.md', 'v3\n');
  assert.equal(succeeded(run(f, ['-Mode', 'Apply'])).writes, 1);
  assert.equal(get(f.destination, policy), 'v3\n');
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).version, '0.1.2');
  assert.equal(get(f.destination, policy), 'v2\n');
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).version, '0.1.1');
  assert.equal(get(f.destination, policy), original);
  assert.equal(get(f.destination, qa), roleText('harness-qa'));
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).version, '0.1.0');
  assert.equal(get(f.destination, policy), original);
  for (const name of [qa, reviewer, skill]) assert.equal(existsSync(path.join(f.destination, name)), false);
  assert.equal(get(f.destination, '.codex/agents/local-role.toml'), 'outside the manifest');
});

test('Restore retains manual edits and restores other tracked files and can resume after reconciliation', (t) => {
  const f = fixture(t);
  succeeded(run(f, ['-Mode', 'Apply']));
  put(f.destination, reviewer, 'hand edit');
  rejected(run(f, ['-Mode', 'Apply']), 'Conflict');
  const first = run(f, ['-Mode', 'Restore']);
  rejected(first, 'Conflict');
  assert.equal(first.writes, 3);
  assert.equal(get(f.destination, reviewer), 'hand edit');
  assert.equal(existsSync(path.join(f.destination, qa)), false);
  assert.equal(readState(f.destination).history[0].changes.length, 1);
  put(f.destination, reviewer, roleText('harness-reviewer'));
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).writes, 1);
  assert.equal(readState(f.destination).history.length, 0);
});

test('rejects personal, out-of-scope roots, invalid ownership paths and transplanted state', (t) => {
  const f = fixture(t);
  rejected(run(f, [], { destination: 'relative' }), 'Error', 'destination-root-must-be-an-absolute-local-path');
  rejected(run(f, ['-Mode', 'Apply'], { destination: path.join(os.homedir(), '.codex') }),
    'Error', 'destination-root-must-be-below-local-temp');
  rejected(run(f, ['-Mode', 'Apply'], { destination: path.dirname(f.root) }),
    'Error', 'destination-root-must-be-below-local-temp');
  rejected(run(f, ['-Mode', 'Apply'], { destination: f.source }), 'Error', 'destination-root-overlaps-source');
  rejected(run(f, ['-Mode', 'Apply'], {
    env: { ...process.env, CODEX_HOME: path.join(f.destination, '.codex') },
  }), 'Error', 'destination-root-overlaps-personal-settings');
  const protectedAlias = path.join(f.root, 'personal-alias');
  mkdirSync(path.join(f.destination, '.codex'));
  symlinkSync(path.join(f.destination, '.codex'), protectedAlias, windows ? 'junction' : 'dir');
  rejected(run(f, ['-Mode', 'Apply'], {
    env: { ...process.env, CODEX_HOME: protectedAlias },
  }), 'Error', 'destination-root-overlaps-personal-settings');
  rejected(run(f, ['-Mode', 'Apply'], { destination: f.destination + path.sep + '..' }),
    'Error', 'unsafe-destination-root-component');
  const assets = f.manifest.artifacts.find(({ kind }) => kind === 'skill')?.files;
  assert.ok(assets);
  assets.push('../outside.md');
  f.save();
  rejected(run(f, ['-Mode', 'Apply']), 'Error', 'manifest-invalid-file');
  assets.pop();
  assets.push('skill.md');
  f.save();
  rejected(run(f, ['-Mode', 'Apply']), 'Error', 'manifest-duplicate-destination');
  assets.pop();
  f.save();
  assert.deepEqual(snapshot(f.destination), {});
  succeeded(run(f, ['-Mode', 'Apply']));
  const elsewhere = path.join(f.root, 'different');
  put(elsewhere, stateFile, get(f.destination, stateFile));
  rejected(run(f, ['-Mode', 'Restore'], { destination: elsewhere }), 'Error', 'state-invalid-or-for-different-destination');
  const forged = readState(f.destination);
  forged.history[0].changes[0].path = '.codex/config.toml';
  put(f.destination, stateFile, JSON.stringify(forged));
  rejected(run(f, ['-Mode', 'Restore']), 'Error', 'state-invalid-or-for-different-destination');
  assert.ok(existsSync(path.join(f.destination, qa)));
});
