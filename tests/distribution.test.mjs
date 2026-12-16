import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  advisor, get, investigator, newSandbox, put, qa, rejected, repository, reviewer, run, snapshot,
  stateFile, succeeded, worker,
} from './helpers/distribution.mjs';

test('production manifest inventories 30 skills, policy, five roles and their provenance', () => {
  const manifest = JSON.parse(get(repository, 'distribution/manifest.json'));
  assert.equal(manifest.version, '0.5.0');
  for (const id of ['windows', 'bug-investigation', 'design-review', 'goal-plan-author', 'issue-driven-development',
    'post-implementation-impact-recovery', 'post-implementation-refactor', 'strict-diff-review',
    'test-boundary-refactor', 'test-coverage-improvement'])
    assert.equal(manifest.artifacts.find(a => a.id === id).origin, 'harnessRelease');
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.origins.cloudflare.revision, '60147cbb773649eadca89cee92b4e0caf02234b4');
  assert.equal(manifest.origins.cloudflare.license, 'Apache-2.0');
  assert.match(get(repository, manifest.origins.cloudflare.notice), /Apache License/);
  assert.match(manifest.origins.harnessBaseline.revision, /^[0-9a-f]{40}$/);

  const skills = manifest.artifacts.filter(({ kind }) => kind === 'skill');
  const skillDirectories = readdirSync(path.join(repository, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
  assert.equal(skills.length, 30);
  assert.deepEqual(skills.map(({ id }) => id).sort(), skillDirectories);
  assert.equal(skills.filter(({ origin }) => origin === 'cloudflare').length, 7);
  const policyFiles = manifest.artifacts.filter(({ kind }) => kind === 'policy');
  assert.equal(policyFiles.length, 1);
  assert.equal(policyFiles[0].sourceRoot, 'policy/windows');
  assert.deepEqual(policyFiles[0].files, ['AGENTS.md']);
  const roles = manifest.artifacts.filter(({ kind }) => kind === 'role');
  assert.deepEqual(roles.map(({ id }) => id).sort(),
    ['harness-design-advisor', 'harness-investigator', 'harness-qa', 'harness-reviewer', 'harness-worker']);
  for (const { sourceRoot, files, origin } of manifest.artifacts) {
    assert.ok(manifest.origins[origin]);
    for (const file of files) assert.ok(statSync(path.join(repository, sourceRoot, file)).isFile());
  }
  for (const { id, sourceRoot, files } of roles) {
    const role = get(repository, path.join(sourceRoot, files[0]));
    assert.match(role, new RegExp(`^name\\s*=\\s*['"]${id}['"]`, 'm'));
    assert.match(role, /^description\s*=\s*['"]/m);
    assert.match(role, /^developer_instructions\s*=\s*['"]/m);
  }
});

test('full isolated package supports default Plan, Apply, Verify, no-op update and Restore', (t) => {
  const f = newSandbox(t);
  put(f.destination, '.codex/config.toml', 'fictional manual configuration');
  put(f.destination, '.agents/skills/disabled-local/SKILL.md', 'fixture outside the manifest');
  put(f.destination, '.agents/skills/cloudflare/local-reference.md', 'fixture next to managed file');
  const before = snapshot(f.destination);
  const plan = succeeded(run(f));
  assert.equal(plan.mode, 'Plan');
  assert.equal(plan.writes, 0);
  assert.equal(plan.files.length, 394);
  assert.ok(plan.files.every(({ status }) => status === 'Create'));
  assert.deepEqual(snapshot(f.destination), before);
  assert.equal(existsSync(path.join(f.destination, 'backups')), false);
  rejected(run(f, ['-Mode', 'Verify']), 'OutOfDate');

  assert.equal(succeeded(run(f, ['-Mode', 'Apply', '-ExpectedPlanDigest', plan.planDigest])).writes, plan.files.length);
  const verify = succeeded(run(f, ['-Mode', 'Verify']));
  assert.equal(verify.skillEntrypoints.length, 30);
  const reviewSkill = '.agents/skills/strict-diff-review';
  const entry = get(f.destination, reviewSkill + '/SKILL.md');
  const references = [...entry.matchAll(/\]\((references\/[^)]+)\)/g)].map(match => match[1]);
  assert.deepEqual(references, ['references/execution-and-output.md']);
  for (const file of references) {
    const installed = get(f.destination, reviewSkill + '/' + file);
    assert.ok(installed.trim());
    assert.equal(installed, get(repository, 'skills/strict-diff-review/' + file));
  }
  assert.deepEqual(verify.roleFiles.sort(), [advisor, investigator, qa, reviewer, worker]);
  assert.ok(verify.files.every(({ sourceSha256, destinationSha256 }) => sourceSha256 === destinationSha256));
  const applied = snapshot(f.destination);
  assert.equal(succeeded(run(f, ['-Mode', 'Apply'])).writes, 0);
  assert.deepEqual(snapshot(f.destination), applied);
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).writes, plan.files.length);
  for (const [name, file] of Object.entries(before)) assert.deepEqual(snapshot(f.destination)[name], file);
  assert.deepEqual(Object.keys(snapshot(f.destination)).sort(), [...Object.keys(before), path.normalize(stateFile)].sort());
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).status, 'NothingToRestore');
});
