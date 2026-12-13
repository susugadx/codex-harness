import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const scripts = [
  'Sync-Harness.ps1', 'HarnessDistribution.Paths.ps1', 'HarnessDistribution.Transaction.ps1',
];
const policy = '.codex/AGENTS.md';
const skill = '.agents/skills/example-skill/SKILL.md';
const qa = '.codex/agents/harness-qa.toml';
const reviewer = '.codex/agents/harness-reviewer.toml';
const worker = '.codex/agents/harness-worker.toml';
const investigator = '.codex/agents/harness-investigator.toml';
const stateFile = 'backups/harness-sync/state.json';
const roleText = (name) => `name = '${name}'\ndescription = 'fixture'\ndeveloper_instructions = 'Read the fixture.'\n`;

function put(root, relative, data) {
  const full = path.join(root, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, data);
}

function newSandbox(t) {
  const tempRoot = windows ? path.join(process.env.LOCALAPPDATA, 'Temp') : '/tmp';
  const root = mkdtempSync(path.join(tempRoot, 'harness-sync-test-'));
  t.after(() => {
    assert.equal(path.dirname(root), tempRoot);
    assert.match(path.basename(root), /^harness-sync-test-/);
    rmSync(root, { recursive: true, force: true });
  });
  const destination = path.join(root, '隔離 試験');
  mkdirSync(destination);
  return { root, destination };
}

function fixture(t) {
  const sandbox = newSandbox(t);
  const source = path.join(sandbox.root, 'source');
  mkdirSync(path.join(source, 'scripts'), { recursive: true });
  for (const script of scripts) {
    copyFileSync(path.join(repository, 'scripts', script), path.join(source, 'scripts', script));
  }
  const origin = {
    repository: 'https://github.com/example/repo', revision: 'a'.repeat(40), license: 'NOASSERTION',
  };
  const manifest = {
    schemaVersion: 1, version: '0.1.0', textExtensions: ['.md', '.yaml', '.toml'], origins: { internal: origin },
    artifacts: [
      { kind: 'policy', id: 'windows', sourceRoot: 'policy/windows', origin: 'internal', files: ['AGENTS.md'] },
      {
        kind: 'skill', id: 'example-skill', sourceRoot: 'skills/example-skill', origin: 'internal', files: ['SKILL.md'],
      },
      ...['harness-qa', 'harness-reviewer'].map((name) => ({
        kind: 'role', id: name, sourceRoot: 'agents', origin: 'internal', files: [`${name}.toml`],
      })),
    ],
  };
  const save = () => put(source, 'distribution/manifest.json', JSON.stringify(manifest));
  save();
  put(source, 'policy/windows/AGENTS.md', '規約\n既定\n');
  put(source, 'skills/example-skill/SKILL.md', '---\nname: example-skill\ndescription: Fixture\n---\n');
  for (const name of ['harness-qa', 'harness-reviewer']) {
    put(source, `agents/${name}.toml`, roleText(name));
  }
  return { ...sandbox, source, manifest, save };
}

function command(source, destination, ...options) {
  return ['-NoProfile', '-NonInteractive', '-File', path.join(source, 'scripts', scripts[0]),
    '-DestinationRoot', destination, ...options];
}

function run(f, options = [], { destination = f.destination, env = process.env } = {}) {
  const result = spawnSync('pwsh', command(f.source ?? repository, destination, ...options), {
    encoding: 'utf8', env, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '', result.stderr);
  return { code: result.status, ...JSON.parse(result.stdout) };
}

function succeeded(report) {
  assert.equal(report.code, 0, JSON.stringify(report).slice(0, 1500));
  return report;
}

function rejected(report, status, reason) {
  assert.notEqual(report.code, 0);
  assert.equal(report.status, status, JSON.stringify(report).slice(0, 1500));
  if (reason) assert.equal(report.reason, reason);
}

function snapshot(root) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => {
      const filename = path.join(entry.parentPath, entry.name);
      return [path.relative(root, filename), {
        modified: statSync(filename, { bigint: true }).mtimeNs, data: readFileSync(filename),
      }];
    }));
}

function get(root, relative) {
  return readFileSync(path.join(root, relative), 'utf8');
}

function readState(destination) {
  return JSON.parse(get(destination, stateFile));
}

async function hold(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]);
  const closed = once(child, 'close');
  let output = '';
  child.stderr.on('data', (data) => { output += data; });
  try {
    for await (const data of child.stdout) {
      output += data;
      if (output.includes('READY')) {
        return async () => {
          child.stdin.end('\n');
          assert.equal((await closed)[0], 0, output);
        };
      }
    }
    assert.fail(output);
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  }
}

test('production manifest inventories 29 skills, policy, four roles and their provenance', () => {
  const manifest = JSON.parse(get(repository, 'distribution/manifest.json'));
  assert.equal(manifest.version, '0.3.0');
  for (const id of ['windows', 'bug-investigation', 'design-review', 'goal-plan-author',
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
  assert.equal(skills.length, 29);
  assert.deepEqual(skills.map(({ id }) => id).sort(), skillDirectories);
  assert.equal(skills.filter(({ origin }) => origin === 'cloudflare').length, 7);
  const policyFiles = manifest.artifacts.filter(({ kind }) => kind === 'policy');
  assert.equal(policyFiles.length, 1);
  assert.equal(policyFiles[0].sourceRoot, 'policy/windows');
  assert.deepEqual(policyFiles[0].files, ['AGENTS.md']);
  const roles = manifest.artifacts.filter(({ kind }) => kind === 'role');
  assert.deepEqual(roles.map(({ id }) => id).sort(),
    ['harness-investigator', 'harness-qa', 'harness-reviewer', 'harness-worker']);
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
  assert.equal(plan.files.length, 392);
  assert.ok(plan.files.every(({ status }) => status === 'Create'));
  assert.deepEqual(snapshot(f.destination), before);
  assert.equal(existsSync(path.join(f.destination, 'backups')), false);
  rejected(run(f, ['-Mode', 'Verify']), 'OutOfDate');

  assert.equal(succeeded(run(f, ['-Mode', 'Apply', '-ExpectedPlanDigest', plan.planDigest])).writes, plan.files.length);
  const verify = succeeded(run(f, ['-Mode', 'Verify']));
  assert.equal(verify.skillEntrypoints.length, 29);
  const reviewSkill = '.agents/skills/strict-diff-review';
  const entry = get(f.destination, reviewSkill + '/SKILL.md');
  const references = [...entry.matchAll(/\]\((references\/[^)]+)\)/g)].map(match => match[1]);
  assert.deepEqual(references, ['references/execution-and-output.md']);
  for (const file of references) {
    const installed = get(f.destination, reviewSkill + '/' + file);
    assert.ok(installed.trim());
    assert.equal(installed, get(repository, 'skills/strict-diff-review/' + file));
  }
  assert.deepEqual(verify.roleFiles.sort(), [investigator, qa, reviewer, worker]);
  assert.ok(verify.files.every(({ sourceSha256, destinationSha256 }) => sourceSha256 === destinationSha256));
  const applied = snapshot(f.destination);
  assert.equal(succeeded(run(f, ['-Mode', 'Apply'])).writes, 0);
  assert.deepEqual(snapshot(f.destination), applied);
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).writes, plan.files.length);
  for (const [name, file] of Object.entries(before)) assert.deepEqual(snapshot(f.destination)[name], file);
  assert.deepEqual(Object.keys(snapshot(f.destination)).sort(), [...Object.keys(before), path.normalize(stateFile)].sort());
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).status, 'NothingToRestore');
});

test('two-role installation upgrades to four and restores exact previous bytes', (t) => {
  const f = fixture(t);
  f.manifest.version = '0.2.0';
  f.save();
  const old = roleText('harness-qa').replaceAll('\n', '\r\n');
  put(f.destination, qa, old);
  succeeded(run(f, ['-Mode', 'Apply']));
  const release = JSON.parse(get(repository, 'distribution/manifest.json'));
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
  assert.equal(succeeded(run(f, ['-Mode', 'Apply', '-ExpectedPlanDigest', plan.planDigest])).writes, 4);
  assert.deepEqual(succeeded(run(f, ['-Mode', 'Verify'])).roleFiles.sort(), [investigator, qa, reviewer, worker]);
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).writes, 4);
  assert.equal(get(f.destination, qa), old);
  assert.equal(get(f.destination, reviewer), roleText('harness-reviewer'));
  for (const file of [worker, investigator]) assert.equal(existsSync(path.join(f.destination, file)), false);
});

test('initial conflicts permit zero writes and Apply checks prior plan digest for source and destination drift', (t) => {
  const f = fixture(t);
  put(f.destination, reviewer, 'manual new content');
  const before = snapshot(f.destination);
  const blocked = run(f, ['-Mode', 'Apply']);
  rejected(blocked, 'Conflict');
  assert.equal(blocked.files.find(({ path }) => path === reviewer).reason, 'unmanaged-content-at-destination');
  assert.deepEqual(snapshot(f.destination), before);
  rmSync(path.join(f.destination, reviewer));

  const plan = succeeded(run(f));
  put(f.source, 'policy/windows/AGENTS.md', 'updated source\n');
  rejected(run(f, ['-Mode', 'Apply', '-ExpectedPlanDigest', plan.planDigest]), 'PlanChanged');
  const refreshed = succeeded(run(f));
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
  assert.equal(plan.files[0].status, 'Adopt');
  assert.equal(plan.files[0].equivalentLineEndings, true);
  assert.equal(succeeded(run(f, ['-Scope', 'Policy', '-Mode', 'Apply'])).writes, 0);
  succeeded(run(f, ['-Scope', 'Policy', '-Mode', 'Verify']));
  assert.equal(get(f.destination, policy), original);
  put(f.destination, policy, '規約\n既定\n');
  const verify = run(f, ['-Scope', 'Policy', '-Mode', 'Verify']);
  rejected(verify, 'Conflict');
  assert.equal(verify.files[0].reason, 'destination-changed-since-apply');

  const skillArtifact = f.manifest.artifacts.find(({ kind }) => kind === 'skill');
  skillArtifact.files.push('reference.md.backup', 'invalid.md');
  f.save();
  put(f.source, 'skills/example-skill/reference.md.backup', 'lines\n');
  put(f.destination, '.agents/skills/example-skill/reference.md.backup', 'lines\r\n');
  put(f.source, 'skills/example-skill/invalid.md', Buffer.from([0xff, 0x0a]));
  put(f.destination, '.agents/skills/example-skill/invalid.md', Buffer.from([0xff, 0x0d, 0x0a]));
  const conflict = run(f, ['-Scope', 'Skills']);
  rejected(conflict, 'Conflict');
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
  const assets = f.manifest.artifacts.find(({ kind }) => kind === 'skill').files;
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

test('rejects links on source and destination ancestors and the journal path', (t) => {
  const f = fixture(t);
  const outside = path.join(f.root, 'outside');
  put(outside, 'SKILL.md', 'outside sentinel');
  const outsideBefore = snapshot(outside);
  const linkedDestination = path.join(f.root, 'link');
  const linkDirectory = (from, to) => symlinkSync(from, to, windows ? 'junction' : 'dir');
  linkDirectory(outside, linkedDestination);
  rejected(run(f, ['-Mode', 'Apply'], { destination: linkedDestination }), 'Error', 'link-or-reparse-point');
  mkdirSync(path.join(f.destination, '.agents'), { recursive: true });
  linkDirectory(outside, path.join(f.destination, '.agents/skills'));
  const destinationConflict = run(f, ['-Mode', 'Apply']);
  rejected(destinationConflict, 'Conflict');
  assert.equal(destinationConflict.files.find(({ path }) => path === skill).reason, 'link-or-reparse-point');
  assert.equal(existsSync(path.join(f.destination, qa)), false);

  const sourceDirectory = path.join(f.source, 'skills/example-skill');
  rmSync(path.join(sourceDirectory, 'SKILL.md'));
  rmdirSync(sourceDirectory);
  linkDirectory(outside, sourceDirectory);
  const sourceConflict = run(f, ['-Mode', 'Apply']);
  rejected(sourceConflict, 'Conflict');
  assert.equal(sourceConflict.files.find(({ path }) => path === skill).reason, 'link-or-reparse-point');
  mkdirSync(path.join(f.destination, 'backups'));
  linkDirectory(outside, path.join(f.destination, 'backups/harness-sync'));
  rejected(run(f, ['-Mode', 'Apply']), 'Error', 'link-or-reparse-point');
  assert.deepEqual(snapshot(outside), outsideBefore);
});

test('a concurrent operation observes a lock even with a Windows-equivalent path spelling', async (t) => {
  const f = fixture(t);
  const normalized = windows ? f.destination.toUpperCase() : f.destination;
  const digest = createHash('sha256').update(normalized).digest('hex');
  const release = await hold(`
    $mutex = [Threading.Mutex]::new($true, '${windows ? "Global\\" : ""}codex-harness-sync-${digest}')
    try { [Console]::WriteLine('READY'); $null = [Console]::ReadLine() }
    finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
  `);
  try {
    rejected(run(f, ['-Mode', 'Apply'], { destination: normalized + path.sep }), 'Busy');
    assert.deepEqual(snapshot(f.destination), {});
  } finally {
    await release();
  }
  assert.equal(succeeded(run(f, ['-Mode', 'Apply'])).writes, 4);
});

test('an actual Windows sharing violation rolls back earlier file changes', { skip: !windows }, async (t) => {
  const f = fixture(t);
  succeeded(run(f, ['-Mode', 'Apply']));
  put(f.source, 'policy/windows/AGENTS.md', 'changed-before-locked-role\n');
  put(f.source, 'agents/harness-reviewer.toml', 'changed-locked-role\n');
  const filename = path.join(f.destination, reviewer).replaceAll("'", "''");
  const release = await hold(`
    $file = [IO.File]::Open('${filename}', [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try { [Console]::WriteLine('READY'); $null = [Console]::ReadLine() }
    finally { $file.Dispose() }
  `);
  try {
    const failed = run(f, ['-Mode', 'Apply']);
    rejected(failed, 'TransactionFailed');
    assert.equal(failed.recovery, 'RolledBack');
    assert.equal(failed.recoveryWrites, 1);
    assert.equal(failed.failure.path, reviewer);
    assert.equal(get(f.destination, policy), '規約\n既定\n');
    assert.equal(get(f.destination, reviewer), roleText('harness-reviewer'));
    assert.equal(readState(f.destination).history.length, 1);
    assert.equal(readState(f.destination).pending, null);
  } finally {
    await release();
  }
  assert.equal(succeeded(run(f, ['-Mode', 'Apply'])).writes, 2);
});

test('Apply and Restore preserve pre-existing staging files without a journal', (t) => {
  const f = fixture(t);
  const directory = path.join(f.destination,'backups/harness-sync');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  put(f.destination, 'backups/harness-sync/stage.tmp', 'unrelated');
  const original = snapshot(directory);
  assert.equal(succeeded(run(f, ['-Mode', 'Apply'])).writes, 4);
  assert.equal(succeeded(run(f, ['-Mode', 'Restore'])).writes, 4);
  const after = snapshot(directory);
  delete after['state.json'];
  assert.deepEqual(after, original);
});

// 試験用のコピーだけで指定した書き込みと履歴確定の間を停止する。
async function interrupt(f,mode,first) {
  const script = 'scripts/HarnessDistribution.Transaction.ps1';
  const original = get(f.source,script);
  const needle = 'Set-SyncManagedFile $Root $change';
  const hook = needle + "\n            if ($change.path -ceq '" + first +
    "') { [Console]::WriteLine('READY'); $null = [Console]::ReadLine() }";
  const instrumented = original.replaceAll(needle + '\n', hook + '\n').replaceAll(needle + '\r\n',hook + '\r\n');
  assert.notEqual(instrumented, original);
  put(f.source,script,instrumented);
  const child = spawn('pwsh',command(f.source,f.destination,'-Mode',mode),{timeout:30000});
  const closed = once(child,'close');
  child.stderr.resume();
  let output = '';
  try {
    for await (const data of child.stdout) {
      output += data;
      if (output.includes('READY')) break;
    }
    assert.match(output,/READY/);
    assert.equal(child.kill(),true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    put(f.source,script,original);
  }
}

test('Restore refers to history within the state limit and can be interrupted and reversed', async (t) => {
  const f = fixture(t);
  const paths = 'scripts/HarnessDistribution.Paths.ps1';
  put(f.source,paths,get(f.source,paths).replace('$syncStateLimit = 128MB','$syncStateLimit = 48KB'));
  put(f.source,'policy/windows/AGENTS.md','x'.repeat(24*1024));
  succeeded(run(f,['-Mode','Apply']));
  await interrupt(f,'Restore',policy);
  const state = readState(f.destination);
  assert.equal(state.pending.mode,'Restore');
  assert.ok(state.pending.paths.includes(policy));
  assert.ok(!existsSync(path.join(f.destination,policy)));
  const plan = run(f);
  rejected(plan,'PendingRecovery');
  const recovery = succeeded(run(f,['-Mode','Recover','-Scope','All','-ExpectedPlanDigest',plan.planDigest]));
  assert.equal(recovery.recovery,'Recovered');
  assert.equal(get(f.destination,policy),'x'.repeat(24*1024));
  assert.equal(succeeded(run(f,['-Mode','Restore'])).writes,4);
  assert.deepEqual(readState(f.destination).history,[]);
  put(f.source,'policy/windows/AGENTS.md','x'.repeat(48*1024));
  const before = snapshot(f.destination);
  rejected(run(f,['-Mode','Apply']),'Error','state-too-large');
  assert.deepEqual(snapshot(f.destination),before);
});

test('Plan rejects a Linux FIFO before opening it', {skip:process.platform !== 'linux'}, t=>{
  const f = fixture(t);
  mkdirSync(path.join(f.destination,'.codex'));
  assert.equal(spawnSync('mkfifo',[path.join(f.destination,policy)]).status,0);
  const plan = run(f,['-Scope','Policy']);
  rejected(plan,'Conflict');
  assert.equal(plan.files[0].reason,'path-is-not-a-regular-file');
});

test('a killed Apply leaves a journal, Plan stays read-only and explicit recovery reverses the partial transaction', { timeout: 90000 }, async (t) => {
  const f = fixture(t);
  const artifact = f.manifest.artifacts.find(({ kind }) => kind === 'skill');
  const first = '.agents/skills/example-skill/references/a-000.md';
  for (let index = 0; index < 150; index += 1) {
    const name = `references/a-${String(index).padStart(3, '0')}.md`;
    artifact.files.push(name);
    put(f.source, `skills/example-skill/${name}`, `fixture-${index}\n`);
  }
  f.save();
  await interrupt(f,'Apply',first.replace('000','001'));
  assert.ok(existsSync(path.join(f.destination, first)));
  assert.equal(readState(f.destination).pending.mode, 'Apply');
  assert.equal(readState(f.destination).history.length, 0);
  put(f.destination, 'backups/harness-sync/stage.tmp', 'not part of the interrupted operation');
  const partial = snapshot(f.destination);
  const pending = run(f);
  rejected(pending, 'PendingRecovery');
  assert.match(pending.planDigest,/^[0-9a-f]{64}$/);
  const recover = ['-Mode','Recover','-Scope','All','-ExpectedPlanDigest',pending.planDigest];
  rejected(run(f,['-Mode','Apply','-Scope','Policy','-ExpectedPlanDigest','0'.repeat(64)]),'PendingRecovery');
  rejected(run(f,['-Mode','Restore']),'PendingRecovery');
  rejected(run(f,['-Mode','Recover']),'PendingRecovery');
  rejected(run(f,['-Mode','Recover','-ExpectedPlanDigest',pending.planDigest]),'PendingRecovery');
  rejected(run(f,['-Mode','Recover','-Scope','Policy','-ExpectedPlanDigest',pending.planDigest]),'PlanChanged');
  rejected(run(f,['-Mode','Recover','-Scope','All','-ExpectedPlanDigest','0'.repeat(64)]),'PlanChanged');
  rejected(run(f, ['-Mode', 'Verify']), 'PendingRecovery');
  assert.deepEqual(snapshot(f.destination), partial);

  put(f.destination, first, 'a post-interruption hand edit');
  const edited = snapshot(f.destination);
  const conflict = run(f, recover);
  assert.equal(conflict.recoveryWrites,0);
  assert.deepEqual(snapshot(f.destination),edited);
  rejected(conflict, 'Conflict');
  assert.equal(conflict.recovery, 'Blocked');
  assert.equal(conflict.files.find(({ path }) => path === first).reason, 'destination-changed-during-interruption');
  assert.equal(get(f.destination, first), 'a post-interruption hand edit');
  assert.equal(readState(f.destination).pending.mode, 'Apply');

  put(f.destination, first, 'fixture-0\n');
  const recovered = succeeded(run(f,recover));
  assert.equal(recovered.recovery, 'Recovered');
  assert.ok(!existsSync(path.join(f.destination, first)));
  const plan = succeeded(run(f));
  const applied = succeeded(run(f, ['-Mode', 'Apply','-ExpectedPlanDigest',plan.planDigest]));
  assert.equal(get(f.destination, 'backups/harness-sync/stage.tmp'), 'not part of the interrupted operation');
  assert.equal(applied.writes, 154);
  const verified = succeeded(run(f, ['-Mode', 'Verify']));
  assert.equal(verified.files.length, 154);
  assert.equal(readState(f.destination).history.length, 1);
  assert.equal(readState(f.destination).pending, null);
});
