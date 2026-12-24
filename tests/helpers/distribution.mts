import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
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
export const roleText = (name: string) => `name = '${name}'\ndescription = 'fixture'\ndeveloper_instructions = 'Read the fixture.'\n`;

export function put(root: string, relative: string, data: string | Buffer) {
  const full = path.join(root, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, data);
}

export function newSandbox(t: TestContext) {
  let tempRoot = '/tmp';
  if (windows) {
    const local = process.env.LOCALAPPDATA;
    assert.ok(local);
    tempRoot = path.join(local, 'Temp');
  }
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

export function fixture(t: TestContext) {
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

export function command(source: string, destination: string, ...options: string[]) {
  return ['-NoProfile', '-NonInteractive', '-File', path.join(source, 'scripts', scripts[0]),
    '-DestinationRoot', destination, ...options];
}

const isList: (value: unknown) => value is unknown[] = Array.isArray;
const isObject = (value: unknown): value is object => value !== null && typeof value === 'object' && !isList(value);
const isStrings = (value: unknown): value is string[] =>
  isList(value) && value.every(item => typeof item === 'string');

interface Artifact {
  id: string;
  kind: string;
  origin: string;
  sourceRoot: string;
  files: string[];
}

function isArtifact(value: unknown): value is Artifact {
  return isObject(value) && 'id' in value && typeof value.id === 'string'
    && 'kind' in value && typeof value.kind === 'string'
    && 'origin' in value && typeof value.origin === 'string'
    && 'sourceRoot' in value && typeof value.sourceRoot === 'string'
    && 'files' in value && isStrings(value.files);
}

export function readRelease() {
  const value: unknown = JSON.parse(get(repository, 'distribution/manifest.json'));
  assert.ok(isObject(value) && 'version' in value && typeof value.version === 'string');
  assert.ok('schemaVersion' in value && typeof value.schemaVersion === 'number');
  assert.ok('artifacts' in value && isList(value.artifacts) && value.artifacts.every(isArtifact));
  assert.ok('origins' in value && isObject(value.origins));
  const origins = new Map<string, unknown>(Object.entries(value.origins));
  const cloudflare = origins.get('cloudflare');
  const baseline = origins.get('harnessBaseline');
  assert.ok(isObject(cloudflare) && 'revision' in cloudflare && 'license' in cloudflare
    && 'notice' in cloudflare && typeof cloudflare.notice === 'string');
  assert.ok(isObject(baseline) && 'revision' in baseline && typeof baseline.revision === 'string');
  return {
    version: value.version, schemaVersion: value.schemaVersion, artifacts: value.artifacts, origins,
    cloudflare: { revision: cloudflare.revision, license: cloudflare.license, notice: cloudflare.notice },
    baselineRevision: baseline.revision,
  };
}

interface ReportFile {
  path: string;
  status: string;
  reason?: string | null;
  sourceSha256?: string | null;
  destinationSha256?: string | null;
  equivalentLineEndings?: boolean;
}

function isReportFile(value: unknown): value is ReportFile {
  return isObject(value) && 'path' in value && typeof value.path === 'string'
    && 'status' in value && typeof value.status === 'string'
    && (!('reason' in value) || value.reason === null || typeof value.reason === 'string')
    && (!('sourceSha256' in value) || value.sourceSha256 === null || typeof value.sourceSha256 === 'string')
    && (!('destinationSha256' in value) || value.destinationSha256 === null || typeof value.destinationSha256 === 'string')
    && (!('equivalentLineEndings' in value) || typeof value.equivalentLineEndings === 'boolean');
}

type Target = { destination: string; source?: string };
type RunOptions = { destination?: string; env?: NodeJS.ProcessEnv };

export function run(f: Target, options: string[] = [], { destination = f.destination, env = process.env }: RunOptions = {}) {
  const result = spawnSync('pwsh', command(f.source ?? repository, destination, ...options), {
    encoding: 'utf8', env, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '', result.stderr);
  const report: unknown = JSON.parse(result.stdout);
  assert.ok(isObject(report) && 'mode' in report && 'status' in report && typeof report.status === 'string');
  const files = 'files' in report ? report.files : undefined;
  const planDigest = 'planDigest' in report ? report.planDigest : undefined;
  const roleFiles = 'roleFiles' in report ? report.roleFiles : undefined;
  const skillEntrypoints = 'skillEntrypoints' in report ? report.skillEntrypoints : undefined;
  const failure = 'failure' in report ? report.failure : undefined;
  assert.ok(files === undefined || (isList(files) && files.every(isReportFile)));
  assert.ok(planDigest === undefined || typeof planDigest === 'string');
  assert.ok(roleFiles === undefined || isStrings(roleFiles));
  assert.ok(skillEntrypoints === undefined || isStrings(skillEntrypoints));
  assert.ok(failure === undefined || (isObject(failure) && 'path' in failure && typeof failure.path === 'string'));
  return {
    ...report, code: result.status, files, planDigest, roleFiles, skillEntrypoints, failure,
    reason: 'reason' in report ? report.reason : undefined,
    version: 'version' in report ? report.version : undefined,
    writes: 'writes' in report ? report.writes : undefined,
    recovery: 'recovery' in report ? report.recovery : undefined,
    recoveryWrites: 'recoveryWrites' in report ? report.recoveryWrites : undefined,
  };
}

export function succeeded(report: ReturnType<typeof run>) {
  assert.equal(report.code, 0, JSON.stringify(report).slice(0, 1500));
  return report;
}

export function rejected(report: ReturnType<typeof run>, status: string, reason?: string) {
  assert.notEqual(report.code, 0);
  assert.equal(report.status, status, JSON.stringify(report).slice(0, 1500));
  if (reason) assert.equal(report.reason, reason);
}

export function snapshot(root: string) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry): [string, { modified: bigint; data: Buffer }] => {
      const filename = path.join(entry.parentPath, entry.name);
      return [path.relative(root, filename), {
        modified: statSync(filename, { bigint: true }).mtimeNs, data: readFileSync(filename),
      }];
    }));
}

export function get(root: string, relative: string) {
  return readFileSync(path.join(root, relative), 'utf8');
}

function isTransaction(value: unknown): value is { changes: { path: string }[] } {
  return isObject(value) && 'changes' in value && isList(value.changes)
    && value.changes.every(change => isObject(change) && 'path' in change && typeof change.path === 'string');
}

export function readState(destination: string) {
  const state: unknown = JSON.parse(get(destination, stateFile));
  assert.ok(isObject(state) && 'history' in state && isList(state.history) && state.history.every(isTransaction));
  assert.ok('pending' in state);
  const { pending } = state;
  assert.ok(pending === null || (isObject(pending) && 'mode' in pending && typeof pending.mode === 'string'));
  // 改ざん試験で変更した箇所以外の履歴・配布先情報をそのまま書き戻す。
  return { ...state, history: state.history, pending };
}
