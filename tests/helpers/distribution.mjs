import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repository = fileURLToPath(new URL('../../', import.meta.url));
export const windows = process.platform === 'win32';
const scripts = [
  'Sync-Harness.ps1', 'HarnessDistribution.Paths.ps1', 'HarnessDistribution.Transaction.ps1',
];
export const policy = '.codex/AGENTS.md';
export const skill = '.agents/skills/example-skill/SKILL.md';
export const qa = '.codex/agents/harness-qa.toml';
export const reviewer = '.codex/agents/harness-reviewer.toml';
export const worker = '.codex/agents/harness-worker.toml';
export const advisor = '.codex/agents/harness-design-advisor.toml';
export const investigator = '.codex/agents/harness-investigator.toml';
export const stateFile = 'backups/harness-sync/state.json';
export const roleText = (name) => `name = '${name}'\ndescription = 'fixture'\ndeveloper_instructions = 'Read the fixture.'\n`;

export function put(root, relative, data) {
  const full = path.join(root, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, data);
}

export function newSandbox(t) {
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

export function fixture(t) {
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

export function command(source, destination, ...options) {
  return ['-NoProfile', '-NonInteractive', '-File', path.join(source, 'scripts', scripts[0]),
    '-DestinationRoot', destination, ...options];
}

export function run(f, options = [], { destination = f.destination, env = process.env } = {}) {
  const result = spawnSync('pwsh', command(f.source ?? repository, destination, ...options), {
    encoding: 'utf8', env, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '', result.stderr);
  return { code: result.status, ...JSON.parse(result.stdout) };
}

export function succeeded(report) {
  assert.equal(report.code, 0, JSON.stringify(report).slice(0, 1500));
  return report;
}

export function rejected(report, status, reason) {
  assert.notEqual(report.code, 0);
  assert.equal(report.status, status, JSON.stringify(report).slice(0, 1500));
  if (reason) assert.equal(report.reason, reason);
}

export function snapshot(root) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => {
      const filename = path.join(entry.parentPath, entry.name);
      return [path.relative(root, filename), {
        modified: statSync(filename, { bigint: true }).mtimeNs, data: readFileSync(filename),
      }];
    }));
}

export function get(root, relative) {
  return readFileSync(path.join(root, relative), 'utf8');
}

export function readState(destination) {
  return JSON.parse(get(destination, stateFile));
}
