import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { inventory, selectAssets } from './helpers/distribution-inventory.mjs';
import {
  advisor, fixture, get, investigator, newSandbox, put, qa, rejected, repository, reviewer, run, snapshot,
  stateFile, succeeded, worker,
} from './helpers/distribution.mjs';

test('production manifest inventories 30 skills, policy, five roles and their provenance', () => {
  const manifest = JSON.parse(get(repository, 'distribution/manifest.json'));
  const { candidates, declared } = inventory(repository, manifest);
  assert.deepEqual(declared, candidates, 'distribution manifest and managed source files differ');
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

test('inventory detects omissions, missing declarations and duplicates while excluding unmanaged files', (t) => {
  const f = fixture(t);
  const matches = () => {
    const { candidates, declared } = inventory(f.source, f.manifest);
    return JSON.stringify(candidates) === JSON.stringify(declared);
  };
  assert.equal(matches(), true);
  rmSync(path.join(f.source, 'policy/windows/AGENTS.md'));
  assert.equal(matches(), false, 'a declared policy is missing');
  put(f.source, 'policy/windows/AGENTS.md', 'fictional policy');
  put(f.source, 'agents/aux-bot.toml', 'fictional role');
  assert.equal(matches(), false, 'a distributable role is unregistered');
  f.manifest.artifacts.push({ sourceRoot: 'agents', files: ['aux-bot.toml'] });
  assert.equal(matches(), true);
  const role = name => ({ source: name, relative: name, destination: `.codex/agents/${name}`, kind: 'Roles' });
  const reference = name => ({ source: name, relative: name,
    destination: `.agents/skills/example-skill/${name}`, kind: 'Skills' });
  assert.deepEqual(selectAssets(f.source, [role('aux.toml'), role('aux-bot.toml'),
    reference('refs./x.md'), reference('refs /x.md'), reference('refs/x.md'), reference('refs/x.backup')]),
  ['aux-bot.toml', 'refs/x.md', 'refs/x.backup']);
  assert.deepEqual(selectAssets(f.source, []), []);
  assert.deepEqual(selectAssets(f.source, [role('aux-bot.toml')]), ['aux-bot.toml']);
  assert.throws(() => selectAssets(path.join(f.root, 'missing'), [role('aux-bot.toml')]),
    /asset classification failed/);
  put(f.source, 'skills/invalid_name/SKILL.md', 'not a valid skill ID');
  assert.equal(matches(), true);
  put(f.source, 'skills/example-skill/references/new.md', 'new fixture');
  assert.equal(matches(), false);
  f.manifest.artifacts[1].files.push('references/new.md');
  assert.equal(matches(), true);
  f.manifest.artifacts[1].files[1] = 'missing.md';
  assert.equal(matches(), false, 'same count cannot hide a replacement');
  f.manifest.artifacts[1].files[1] = 'references/new.md';
  rmSync(path.join(f.source, 'skills/example-skill/references/new.md'));
  assert.equal(matches(), false, 'a declared source is missing');
  put(f.source, 'skills/example-skill/references/new.md', 'new fixture');
  f.manifest.artifacts[1].files.push('missing.md');
  assert.equal(matches(), false);
  f.manifest.artifacts[1].files.pop();
  f.manifest.artifacts[1].files.push('SKILL.md');
  assert.equal(matches(), false);
  f.manifest.artifacts[1].files.pop();
  put(f.source, 'skills/example-skill/notes.txt', 'not a distributable format');
  put(f.source, 'skills/example-skill/references/draft notes.md', 'not a valid asset path');
  put(f.source, 'skills/example-skill/references/-draft.md', 'not a valid asset path');
  put(f.source, 'policy/windows/notes.md', 'not the policy entry');
  put(f.source, 'agents/notes.txt', 'not a role');
  assert.equal(matches(), true);
  put(f.source, 'skills/example-skill/references/old.backup', 'distributable backup');
  assert.equal(matches(), false);
  f.manifest.artifacts[1].files.push('references/old.backup');
  assert.equal(matches(), true);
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
