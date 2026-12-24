import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { inventory, selectAssets } from './helpers/distribution-inventory.mts';
import {
  advisor, get, investigator, newSandbox, put, qa, readRelease, rejected, repository, reviewer, run, snapshot,
  stateFile, succeeded, worker,
} from './helpers/distribution.mts';

test('production manifest inventories 31 skills, policy, five roles and their provenance', () => {
  const manifest = readRelease();
  const { candidates, declared } = inventory(repository, manifest);
  assert.deepEqual(declared, candidates, 'distribution manifest and managed source files differ');
  assert.equal(manifest.version, '0.6.0');
  for (const id of ['windows', 'bug-investigation', 'design-review', 'goal-plan-author', 'issue-driven-development',
    'go-concurrency-lifecycle', 'go-state-lifecycle-change', 'preparatory-refactor',
    'package-boundary-refactor', 'rust-tauri-app-engineering',
    'security-boundary-change', 'shared-contract-change',
    'post-implementation-impact-recovery', 'post-implementation-refactor', 'skill-evaluation', 'strict-diff-review',
    'test-boundary-refactor', 'test-coverage-improvement'])
    assert.equal(manifest.artifacts.find(a => a.id === id)?.origin, 'harnessRelease');
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.cloudflare.revision, '60147cbb773649eadca89cee92b4e0caf02234b4');
  assert.equal(manifest.cloudflare.license, 'Apache-2.0');
  assert.match(get(repository, manifest.cloudflare.notice), /Apache License/);
  assert.match(manifest.baselineRevision, /^[0-9a-f]{40}$/);

  const skills = manifest.artifacts.filter(({ kind }) => kind === 'skill');
  const skillDirectories = readdirSync(path.join(repository, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
  assert.equal(skills.length, 31);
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
    assert.ok(manifest.origins.get(origin));
    for (const file of files) assert.ok(statSync(path.join(repository, sourceRoot, file)).isFile());
  }
  for (const { id, sourceRoot, files } of roles) {
    const role = get(repository, path.join(sourceRoot, files[0]));
    assert.match(role, new RegExp(`^name\\s*=\\s*['"]${id}['"]`, 'm'));
    assert.match(role, /^description\s*=\s*['"]/m);
    assert.match(role, /^developer_instructions\s*=\s*['"]/m);
  }
});

function inventoryFixture(t: TestContext) {
  const { root } = newSandbox(t);
  const rules = 'scripts/HarnessDistribution.Paths.ps1';
  put(root, rules, get(repository, rules));
  put(root, 'policy/windows/AGENTS.md', 'fictional policy');
  put(root, 'agents/example.toml', 'fictional role');
  put(root, 'skills/example-skill/SKILL.md', 'fictional skill');
  const skillFiles = ['SKILL.md'];
  const manifest = { artifacts: [
    { sourceRoot: 'policy/windows', files: ['AGENTS.md'] },
    { sourceRoot: 'agents', files: ['example.toml'] },
    { sourceRoot: 'skills/example-skill', files: skillFiles }
  ] };
  return { root, manifest, skillFiles };
}

const originalAssets = ['agents/example.toml', 'policy/windows/AGENTS.md', 'skills/example-skill/SKILL.md'];

test('inventory identifies missing policy and unlisted roles from independent lists', t => {
  const { root, manifest } = inventoryFixture(t);
  assert.deepEqual(inventory(root, manifest), { candidates: originalAssets, declared: originalAssets });

  rmSync(path.join(root, 'policy/windows/AGENTS.md'));
  const missing = inventory(root, manifest);
  assert.deepEqual(missing.candidates, ['agents/example.toml', 'skills/example-skill/SKILL.md']);
  assert.deepEqual(missing.declared, originalAssets);
  put(root, 'policy/windows/AGENTS.md', 'fictional policy');

  put(root, 'agents/aux-bot.toml', 'fictional role');
  const candidatesWithRole = ['agents/aux-bot.toml', ...originalAssets];
  assert.deepEqual(inventory(root, manifest), { candidates: candidatesWithRole, declared: originalAssets });
  manifest.artifacts.push({ sourceRoot: 'agents', files: ['aux-bot.toml'] });
  assert.deepEqual(inventory(root, manifest), { candidates: candidatesWithRole, declared: candidatesWithRole });
});

test('skill inventory detects same-count substitutions, missing sources and duplicate declarations', t => {
  const { root, manifest, skillFiles } = inventoryFixture(t);
  const source = 'references/new.md';
  const fullName = 'skills/example-skill/' + source;
  const assets = [...originalAssets, fullName];
  put(root, fullName, 'new fixture');
  assert.deepEqual(inventory(root, manifest), { candidates: assets, declared: originalAssets });
  skillFiles.push(source);
  assert.deepEqual(inventory(root, manifest), { candidates: assets, declared: assets });

  skillFiles[1] = 'missing.md';
  assert.deepEqual(inventory(root, manifest), {
    candidates: assets, declared: [...originalAssets, 'skills/example-skill/missing.md']
  });
  skillFiles[1] = source;
  rmSync(path.join(root, fullName));
  assert.deepEqual(inventory(root, manifest), { candidates: originalAssets, declared: assets });
  put(root, fullName, 'new fixture');

  skillFiles.push('missing.md');
  assert.deepEqual(inventory(root, manifest), {
    candidates: assets, declared: [...originalAssets, 'skills/example-skill/missing.md', fullName]
  });
  skillFiles[2] = 'SKILL.md';
  assert.deepEqual(inventory(root, manifest), {
    candidates: assets, declared: [...originalAssets, fullName, 'skills/example-skill/SKILL.md'].sort()
  });
});

test('distribution path classification distinguishes managed names, exclusions and classifier failure', t => {
  const { root } = newSandbox(t);
  const role = (name: string) => ({ source: name, relative: name, destination: '.codex/agents/' + name, kind: 'Roles' } as const);
  const ref = (name: string) => ({ source: name, relative: name, destination: '.agents/skills/example-skill/' + name, kind: 'Skills' } as const);
  assert.deepEqual(selectAssets(repository, [role('aux.toml'), role('aux-bot.toml'),
    ref('refs./x.md'), ref('refs /x.md'), ref('refs/x.md'), ref('refs/x.backup')]),
  ['aux-bot.toml', 'refs/x.md', 'refs/x.backup']);
  assert.deepEqual(selectAssets(repository, []), []);
  assert.deepEqual(selectAssets(repository, [role('aux-bot.toml')]), ['aux-bot.toml']);
  assert.throws(() => selectAssets(path.join(root, 'missing'), [role('aux-bot.toml')]), /asset classification failed/);
});

test('unmanaged source entries stay excluded, and a valid backup reference must be declared', t => {
  const { root, manifest, skillFiles } = inventoryFixture(t);
  for (const filename of ['skills/invalid_name/SKILL.md', 'skills/example-skill/notes.txt',
    'skills/example-skill/references/draft notes.md', 'skills/example-skill/references/-draft.md',
    'policy/windows/notes.md', 'agents/notes.txt']) put(root, filename, 'excluded fixture');
  assert.deepEqual(inventory(root, manifest), { candidates: originalAssets, declared: originalAssets });
  put(root, 'skills/example-skill/references/old.backup', 'distributable backup');
  const assets = [...originalAssets, 'skills/example-skill/references/old.backup'];
  assert.deepEqual(inventory(root, manifest), { candidates: assets, declared: originalAssets });
  skillFiles.push('references/old.backup');
  assert.deepEqual(inventory(root, manifest), { candidates: assets, declared: assets });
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
  assert.ok(plan.files && typeof plan.planDigest === 'string');
  assert.equal(plan.files.length, 397);
  assert.ok(plan.files.every(({ status }) => status === 'Create'));
  assert.deepEqual(snapshot(f.destination), before);
  assert.equal(existsSync(path.join(f.destination, 'backups')), false);
  rejected(run(f, ['-Mode', 'Verify']), 'OutOfDate');

  assert.equal(succeeded(run(f, ['-Mode', 'Apply', '-ExpectedPlanDigest', plan.planDigest])).writes, plan.files.length);
  const verify = succeeded(run(f, ['-Mode', 'Verify']));
  assert.ok(verify.files && verify.skillEntrypoints && verify.roleFiles);
  assert.equal(verify.skillEntrypoints.length, 31);
  for (const [id, expected] of [
    ['strict-diff-review', ['references/execution-and-output.md']],
    ['skill-evaluation', ['references/cases.md', 'references/grading.md']],
  ] as const) {
    const skill = '.agents/skills/' + id;
    const entry = get(f.destination, skill + '/SKILL.md');
    const references = [...entry.matchAll(/\]\((references\/[^)]+)\)/g)].map(match => match[1]);
    assert.deepEqual(references, expected);
    for (const file of references) {
      const installed = get(f.destination, skill + '/' + file);
      assert.ok(installed.trim());
      assert.equal(installed, get(repository, 'skills/' + id + '/' + file));
    }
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
