import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitExe, sha256 } from '../scripts/lib/target.mjs';
import { newWork, readLedger, reserve, settle, updateLedger } from '../scripts/lib/work.mjs';

const script = fileURLToPath(new URL('../scripts/artifact-handoff.mjs', import.meta.url));

type Command = 'save' | 'retry' | 'candidates' | 'draft-grant';
interface Invocation {
  cwd?: string; input?: string | Buffer; nodeArgs?: string[]; env?: NodeJS.ProcessEnv;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function jsonObject(text: string) {
  const value: unknown = JSON.parse(text);
  assert.ok(isObject(value));
  return value;
}

// 完全一致と非開示の検査には、項目を削らず受け取ったままの応答を使う。
function savedFile({ json }: { json: { local?: unknown } }) {
  const { local } = json;
  assert.ok(isObject(local) && typeof local.file === 'string' && typeof local.sha256 === 'string');
  return { file: local.file, sha256: local.sha256, bytes: local.bytes };
}

function registration({ json }: { json: { registration?: unknown } }) {
  assert.ok(isObject(json.registration));
  return json.registration;
}

function isCapture(value: object): value is { text: string; project: string } {
  return 'text' in value && typeof value.text === 'string' && 'project' in value && typeof value.project === 'string';
}

function captured(file: string) {
  const call = jsonObject(readFileSync(file, 'utf8'));
  assert.ok(isCapture(call));
  return call;
}

function invokeHandoff(command: Command, args: string[], { cwd, input, nodeArgs = [], env = process.env }: Invocation) {
  const result = spawnSync(process.execPath, [...nodeArgs, script, command, ...args], {
    cwd, input, env, encoding: 'utf8', timeout: 15000
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 73, 'local-only operation started registration');
  assert.equal(result.stderr, '');
  return { status: result.status, json: jsonObject(result.stdout), stdout: result.stdout };
}

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'handoff-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = path.join(root, 'private-ledger');
  const config = path.join(root, 'owner config & relay.json');
  const exe = realpathSync.native(process.execPath);
  const repo = path.join(root, 'work & trial');
  mkdirSync(repo);
  execFileSync(gitExe, ['init', '-q'], { cwd: repo, windowsHide: true });
  updateLedger(ledger, previous => {
    assert.equal(previous, null);
    const work = newWork('job1');
    reserve(work, { id: 'trial1', role: 'parent', agent: 'lead', artifactWorktree: repo });
    reserve(work, { id: 'legacy', role: 'worker', agent: 'helper' });
    settle(work, 'legacy', 'completed');
    return work;
  });
  const identity = ['--work', 'job1', '--attempt', 'trial1', '--kind', 'handoff'];
  const local = ['--ledger', ledger, ...identity, '--format', 'md'];
  const connection = ['--project', 'sample', '--bridge-exe', exe, '--bridge-config', config];
  const bridgeSource = [
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "const [configKey, configPath, projectKey, project] = process.argv.slice(2);",
    "assert.deepEqual([configKey, projectKey], ['-config', '-project']);",
    "const cfg = JSON.parse(fs.readFileSync(configPath));",
    "assert.equal(process.cwd(), cfg.repo);",
    "const { text, ...metadata } = JSON.parse(fs.readFileSync(0));",
    "fs.writeFileSync(cfg.capture, JSON.stringify({ text, project, ...metadata }));",
    "if (cfg.mode === 'reject') { console.error('対象を取得できません'); process.exit(1); }",
    "if (cfg.mode === 'lost') { console.error('raw-child-output'); process.exit(9); }",
    "if (cfg.mode === 'timeout') { setInterval(() => {}, 1000); return; }",
    "if (cfg.mode === 'wrong') metadata.attempt_id = 'unrelated';",
    "console.log(JSON.stringify({ project_id: project, artifact_id: 'a-' + '1'.repeat(32), ...metadata, ...(cfg.mode === 'small-receipt' ? {} : { extra: text }) }));"
  ].join('\n');
  const capture = path.join(root, 'bridge-call.json');
  const configure = (mode: 'reject' | 'lost' | 'wrong' | 'okay' | 'small-receipt' | 'timeout') =>
    writeFileSync(config, JSON.stringify({ mode, repo, capture }));
  writeFileSync(path.join(repo, 'register-artifact'), bridgeSource);
  function cli(command: Command, args: string[], { cwd = repo, ...options }: Invocation = {}) {
    return invokeHandoff(command, args, { cwd, ...options });
  }
  function save(args: string[], options: Invocation & { input: string | Buffer }) {
    return cli('save', [...args, '--sha256', sha256(options.input)], options);
  }
  return { root, repo, ledger, exe, config, capture, configure, identity, local, connection, cli, save };
}

test('saved bytes are also the Bridge input, with a constrained receipt and no text in output', t => {
  const f = fixture(t);
  f.configure('okay');
  const content = Buffer.from('# 共有用\r\n\r\n日本語と \u{1f4dd}\n');
  const result = f.save([...f.local, ...f.connection], { input: content });
  assert.equal(result.status, 0);
  assert.deepEqual(result.json.registration, {
    status: 'registered', project_id: 'sample', artifact_id: 'a-' + '1'.repeat(32)
  });
  const local = savedFile(result);
  assert.deepEqual(readFileSync(local.file), content);
  assert.equal(local.sha256, sha256(content));
  assert.equal(local.bytes, content.length);
  const call = captured(f.capture);
  assert.deepEqual(Object.keys(call).sort(), ['attempt_id', 'format', 'kind', 'project', 'text', 'work_id']);
  assert.deepEqual(Buffer.from(call.text), content);
  assert.equal(call.project, 'sample');
  assert.ok(!result.stdout.includes('日本語'));
  const attempts = readLedger(f.ledger)?.attempts;
  assert.ok(Array.isArray(attempts));
  const [trial, legacy]: unknown[] = attempts;
  assert.ok(isObject(trial) && typeof trial.artifactWorktreeId === 'string' && isObject(legacy));
  assert.equal(trial.artifactWorktree, f.repo);
  assert.match(trial.artifactWorktreeId, /^[0-9a-f]{64}$/);
  assert.equal(Object.hasOwn(legacy, 'artifactWorktree'), false);
});

test('Bridge refusal and wrong receipt preserve the local result, and retry uses that exact file', t => {
  const f = fixture(t);
  const input = 'published body 雛形\n';
  f.configure('reject');
  const failed = f.save([...f.local, ...f.connection], { input });
  assert.equal(failed.status, 2);
  assert.deepEqual(failed.json.registration, { status: 'failed', project_id: 'sample', reason: 'bridge_rejected', publication: 'rejected' });
  assert.equal(readFileSync(savedFile(failed).file, 'utf8'), input);
  assert.ok(!failed.stdout.includes('raw-child-output'));
  assert.ok(!failed.stdout.includes('published body'));
  const args = [...f.local, ...f.connection, '--sha256', savedFile(failed).sha256];
  f.configure('wrong');
  const wrong = f.cli('retry', args);
  assert.equal(wrong.status, 2);
  assert.equal(registration(wrong).reason, 'bridge_response_invalid');
  assert.equal(registration(wrong).publication, 'unconfirmed');
  f.configure('okay');
  const retry = f.cli('retry', args);
  assert.equal(retry.status, 0);
  assert.deepEqual(retry.json.local, failed.json.local);
  assert.equal(captured(f.capture).text, input);
  f.save([...f.local, ...f.connection], { input });
  assert.equal(readdirSync(path.dirname(savedFile(retry).file)).length, 1);
  writeFileSync(savedFile(retry).file, 'changed locally');
  rmSync(f.capture);
  assert.equal(f.cli('retry', args).json.error, 'saved_bytes_mismatch');
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
});

test('no registration options keeps the new artifact local and invalid inputs create no files', t => {
  const f = fixture(t);
  const run = (args: string[], input: string | Buffer) => f.cli('save', args, { input });
  assert.equal(run(f.local, Buffer.alloc(32769, 'x')).json.error, 'text_too_large');
  assert.equal(run(f.local, Buffer.from([0x80])).json.error, 'invalid_utf8');
  assert.equal(run(f.local, 'hello\u0000').json.error, 'invalid_text');
  assert.equal(run(f.local, '').json.error, 'invalid_text');
  assert.equal(run(f.local, '\ufeff  \t\r\n').json.error, 'invalid_text');
  assert.equal(run(f.local, 'text\u007f').json.error, 'invalid_text');
  assert.equal(run(f.local, 'text\u0085').json.error, 'invalid_text');
  assert.equal(run([...f.local, '--project', 'sample'], 'payload').json.error, 'registration_options_required');
  const repeated = run([...f.local, '--kind', 'other'], 'payload');
  assert.equal(repeated.json.error, 'invalid_options');
  assert.throws(() => readdirSync(path.join(f.ledger, 'artifacts')), { code: 'ENOENT' });
  const local = run(f.local, Buffer.alloc(32768, 'x'));
  assert.equal(local.status, 0);
  assert.equal(registration(local).status, 'not_requested');
  assert.equal(savedFile(local).bytes, 32768);
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
  const missing = f.save([...f.local, ...f.connection], { input: 'shareable input' });
  assert.equal(missing.status, 2);
  assert.equal(registration(missing).reason, 'bridge_paths_unavailable');
  assert.equal(registration(missing).publication, 'not_attempted');
  assert.equal(readFileSync(savedFile(missing).file, 'utf8'), 'shareable input');
});

test('unbound or mismatched attempts and other worktree roots cannot register', t => {
  const f = fixture(t);
  f.configure('okay');
  const other = path.join(f.root, 'other');
  mkdirSync(other);
  execFileSync(gitExe, ['init', '-q'], { cwd: other, windowsHide: true });
  const local = [...f.local];
  local[local.indexOf('--attempt') + 1] = 'legacy';
  for (const [cwd, options] of [[f.repo, local], [other, f.local]] as const) {
    const result = f.save([...options, ...f.connection], { cwd, input: 'shareable text' });
    assert.equal(result.status, 1);
    assert.equal(result.json.error, 'artifact_attempt_worktree_mismatch');
  }
  const sub = path.join(f.repo, 'sub');
  mkdirSync(sub);
  assert.equal(f.save([...f.local, ...f.connection], { cwd: sub, input: 'body' }).status, 1);
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
  assert.throws(() => readdirSync(path.join(f.ledger, 'artifacts')), { code: 'ENOENT' });
});

test('artifact lookup stops at the first matching attempt or unreadable row', t => {
  const f = fixture(t);
  const work = readLedger(f.ledger);
  assert.ok(work && Array.isArray(work.attempts));
  const [reserved]: unknown[] = work.attempts;
  assert.ok(isObject(reserved));
  function save(attempts: unknown[]) {
    writeFileSync(path.join(f.ledger, 'work.json'), JSON.stringify({ ...work, attempts }));
    return f.save(f.local, { input: 'trial order' });
  }
  const unreadable = save([null, reserved]);
  assert.equal(unreadable.status, 1);
  assert.deepEqual(unreadable.json, { error: 'artifact_operation_failed' });
  const wrong = save([{ id: 'trial1' }, reserved]);
  assert.equal(wrong.status, 1);
  assert.deepEqual(wrong.json, { error: 'artifact_attempt_worktree_mismatch' });
  assert.throws(() => readdirSync(path.join(f.ledger, 'artifacts')), { code: 'ENOENT' });
  const saved = save([{ id: 'other' }, reserved, null]);
  assert.equal(saved.status, 0, saved.stdout);
  assert.equal(readFileSync(savedFile(saved).file, 'utf8'), 'trial order');
});

function candidateCli(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'handoff-candidates-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const preload = path.join(root, 'observe-registration.mjs');
  writeFileSync(preload, [
    "import childProcess from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const spawn = childProcess.spawnSync;",
    "childProcess.spawnSync = (command, args, options) => {",
    "  if (args?.[0] === 'register-artifact') process.exit(73);",
    "  return spawn(command, args, options);",
    "};",
    "syncBuiltinESMExports();"
  ].join('\n'));
  const cli = (command: Command, args: string[]) => invokeHandoff(command, ['--root', root, ...args], {
    cwd: root, nodeArgs: ['--import', pathToFileURL(preload).href]
  });
  return {
    root, candidates: () => cli('candidates', []),
    draft: (file: string, id = 'past-doc') => cli('draft-grant',
      ['--file', file, '--id', id, '--work', 'job1', '--attempt', 'trial1', '--kind', 'handoff'])
  };
}

test('candidate discovery returns only eligible file metadata', t => {
  const { root, candidates } = candidateCli(t);
  mkdirSync(path.join(root, 'records'));
  const body = '# 既存資料\r\n';
  writeFileSync(path.join(root, 'records', 'chosen.md'), body);
  writeFileSync(path.join(root, 'large.txt'), Buffer.alloc(32769, 'a'));
  writeFileSync(path.join(root, '.hidden.md'), 'hidden data');
  writeFileSync(path.join(root, 'private.json'), 'raw');
  mkdirSync(path.join(root, '.git'));
  writeFileSync(path.join(root, '.git', 'ignored.txt'), 'raw');

  const result = candidates();
  assert.equal(result.status, 0);
  assert.deepEqual(result.json.candidates, [{ file: 'records/chosen.md', bytes: Buffer.byteLength(body) }]);
  assert.equal(result.json.truncated, false);
  assert.ok(!result.stdout.includes('既存資料'));
  assert.equal(invokeHandoff('candidates', ['--root', realpathSync.native(homedir())], { cwd: root }).status, 1);
});

test('candidate discovery bounds the result and reports truncation', t => {
  const { root, candidates } = candidateCli(t);
  for (let index = 0; index < 110; index++) writeFileSync(path.join(root, index + '.txt'), 'draft');

  const result = candidates();
  assert.equal(result.status, 0);
  assert.ok(Array.isArray(result.json.candidates));
  assert.equal(result.json.candidates.length, 100);
  assert.equal(result.json.truncated, true);
});

test('a past approval draft pins one eligible file and keeps its text private', t => {
  const { root, draft } = candidateCli(t);
  mkdirSync(path.join(root, 'records'));
  const body = '# 既存資料\r\n';
  const file = path.join(root, 'records', 'chosen.md');
  writeFileSync(file, body);
  writeFileSync(path.join(root, '.hidden.md'), body);
  writeFileSync(path.join(root, 'private.json'), body);
  writeFileSync(path.join(root, 'large.txt'), Buffer.alloc(32769, 'a'));

  const result = draft('records/chosen.md');
  assert.equal(result.status, 0);
  assert.deepEqual(result.json, {
    id: 'past-doc', file, sha256: sha256(body), work_id: 'job1', attempt_id: 'trial1', kind: 'handoff'
  });
  assert.ok(!result.stdout.includes('既存資料'));
  for (const selection of ['../past.md', '.hidden.md', 'private.json', 'large.txt']) {
    const refused = draft(selection);
    assert.equal(refused.status, 1, selection);
  }
  assert.equal(draft('records/chosen.md', 'a-reserved').status, 1);
});

test('past candidate discovery and approval drafts reject linked entries', t => {
  const { root, candidates, draft } = candidateCli(t);
  const records = path.join(root, 'records');
  mkdirSync(records);
  const file = path.join(records, 'chosen.md');
  writeFileSync(file, 'shareable text');
  symlinkSync(records, path.join(root, 'alias'), 'junction');
  assert.equal(draft('records/chosen.md').status, 0);
  assert.equal(draft('alias/chosen.md').status, 1);
  const listed = candidates().json.candidates;
  assert.ok(Array.isArray(listed));
  assert.deepEqual(listed.map((candidate: unknown) => {
    assert.ok(isObject(candidate));
    return candidate.file;
  }), ['records/chosen.md']);

  linkSync(file, path.join(root, 'hardlink.txt'));
  assert.equal(draft('hardlink.txt').status, 1);
  assert.equal(draft('records/chosen.md').status, 1);
  assert.deepEqual(candidates().json.candidates, []);
});

test('interruption after publishing leaves a single-link result that retry can register', t => {
  const f = fixture(t);
  f.configure('okay');
  const input = 'interrupted publication\n';
  const preload = path.join(f.root, 'interrupt.mjs');
  writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "for (const key of ['linkSync','renameSync']) {",
    "  const original = fs[key];",
    "  fs[key] = (from, to) => {",
    "    original(from, to);",
    "    if (String(from).includes('.save-')) process.exit(71);",
    "  };",
    "}",
    "syncBuiltinESMExports();"
  ].join('\n'));
  const child = spawnSync(realpathSync.native(process.execPath), [
    '--import', pathToFileURL(preload).href, script, 'save', ...f.local, ...f.connection, '--sha256', sha256(input)
  ], { cwd: f.repo, input, timeout: 15000 });
  assert.ifError(child.error);
  assert.equal(child.status, 71);
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
  const retried = f.cli('retry', [...f.local, ...f.connection]);
  assert.equal(retried.status, 0, retried.stdout);
  assert.equal(registration(retried).status, 'registered');
  assert.equal(lstatSync(savedFile(retried).file).nlink, 1);
  assert.equal(readFileSync(savedFile(retried).file, 'utf8'), input);
});

interface SaveObservation {
  report: {
    slot: number; startedAt: string | null; endedAt: string | null;
    status: number | null; signal: NodeJS.Signals | null;
    errors: ('spawn' | 'child' | 'stdin' | 'stdout' | 'stderr')[];
    reply: 'missing' | 'invalid' | 'artifact_operation_failed' | 'other-cli-error' | 'saved';
  };
  local?: { file: string; sha256: string };
}

function observeSaveChild(f: ReturnType<typeof fixture>, input: Buffer, slot: number) {
  return new Promise<SaveObservation>(resolve => {
    const report: SaveObservation['report'] = {
      slot, startedAt: null, endedAt: null, status: null, signal: null, errors: [], reply: 'missing'
    };
    let stdout = '';
    function close(status: number | null, signal: NodeJS.Signals | null) {
      report.endedAt = new Date().toISOString();
      report.status = status;
      report.signal = signal;
      let local;
      if (stdout.trim()) {
        report.reply = 'invalid';
        try {
          const reply: unknown = JSON.parse(stdout);
          if (isObject(reply) && reply.error === 'artifact_operation_failed') {
            // This public error groups internal exceptions whose cause is unknown to the caller.
            report.reply = 'artifact_operation_failed';
          } else if (isObject(reply) && typeof reply.error === 'string') {
            report.reply = 'other-cli-error';
          } else if (isObject(reply) && isObject(reply.local) &&
              typeof reply.local.file === 'string' && typeof reply.local.sha256 === 'string') {
            report.reply = 'saved';
            local = { file: reply.local.file, sha256: reply.local.sha256 };
          }
        } catch {
          // Keep the invalid reply classification without exposing child output.
        }
      }
      resolve({ report, local });
    }

    let child;
    try {
      child = spawn(f.exe, [script, 'save', ...f.local], { cwd: f.repo, timeout: 15000 });
    } catch {
      report.errors.push('spawn');
      close(null, null);
      return;
    }
    child.once('spawn', () => { report.startedAt = new Date().toISOString(); });
    child.on('error', () => { report.errors.push('child'); });
    for (const stream of ['stdin', 'stdout', 'stderr'] as const) {
      child[stream].on('error', () => { report.errors.push(stream); });
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.resume();
    // Wait for stream teardown even when the child or its input reports an error.
    child.once('close', close);
    child.stdin.end(input);
  });
}

function fixtureDirectory(directory: string) {
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error('unexpected fixture directory type');
  return entry;
}

interface PublicationState {
  scopes: number | null; versions: number | null; links: number | null;
  file: 'unobserved' | 'missing' | 'regular' | 'unexpected-type' | 'observation-failed';
  contentMatches: boolean | null; hashMatches: boolean | null;
}
function observePublishedFile(ledger: string, input: Buffer, digest: string) {
  const state: PublicationState = {
    scopes: null, versions: null, file: 'unobserved', links: null, contentMatches: null, hashMatches: null
  };
  let file;
  try {
    // Find the artifact in the fixture, independently of receipts that may be absent or wrong.
    const artifacts = path.join(ledger, 'artifacts');
    const scopes = fixtureDirectory(artifacts) ? readdirSync(artifacts) : [];
    state.scopes = scopes.length;
    if (scopes.length === 0) state.file = 'missing';
    if (scopes.length !== 1) return { state };

    const scope = path.join(artifacts, scopes[0]);
    if (!fixtureDirectory(scope)) throw new Error('fixture scope disappeared');
    state.versions = readdirSync(scope).length;
    const version = path.join(scope, digest);
    file = path.join(version, 'artifact.md');
    const entry = fixtureDirectory(version) && lstatSync(file, { throwIfNoEntry: false });
    state.file = !entry ? 'missing' : entry.isFile() ? 'regular' : 'unexpected-type';
    if (entry?.isFile()) {
      state.links = entry.nlink;
      const bytes = entry.size === input.length ? readFileSync(file) : null;
      state.contentMatches = bytes !== null && bytes.equals(input);
      state.hashMatches = bytes !== null && sha256(bytes) === digest;
    }
  } catch {
    state.file = 'observation-failed';
  }
  return { state, file };
}

test('parallel publication of the same bytes returns one complete single-link artifact', async t => {
  const f = fixture(t);
  const input = Buffer.from('concurrent publication\n');
  const digest = sha256(input);
  for (const condition of ['absent-version', 'existing-empty-version']) {
    const children = await Promise.all(Array.from({ length: 6 }, (_, index) => observeSaveChild(f, input, index + 1)));
    const { state, file } = observePublishedFile(f.ledger, input, digest);
    const replies = children.map(({ report, local }) => ({
      ...report, fileMatches: local ? local.file === file : null, hashMatches: local ? local.sha256 === digest : null
    }));
    const allSaved = replies.every(reply => reply.startedAt && reply.status === 0 && reply.signal === null &&
      reply.errors.length === 0 && reply.fileMatches && reply.hashMatches);
    const intact = state.scopes === 1 && state.versions === 1 && state.file === 'regular' &&
      state.links === 1 && state.contentMatches && state.hashMatches;
    assert.ok(allSaved && intact, JSON.stringify({ operation: 'save', condition, children: replies, final: state }));
    if (condition === 'absent-version') {
      assert.ok(file);
      rmSync(file);
    }
  }
});

test('a linked worktree recreated with the same path and Git registration name requires a new attempt', t => {
  const f = fixture(t);
  const git = (...args: string[]) => execFileSync(gitExe, args, { cwd: f.repo, windowsHide: true });
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
  const linked = path.join(f.root, 'checkout');
  const add = () => git('worktree', 'add', '-q', '--detach', linked, 'HEAD');
  add();
  function bind(id: string) {
    updateLedger(f.ledger, work => {
      assert.ok(work);
      reserve(work, { id, role: 'parent', agent: 'lead', task: id, artifactWorktree: linked });
      settle(work, id, 'completed');
      return work;
    });
    const local = [...f.local];
    local[local.indexOf('--attempt') + 1] = id;
    return local;
  }
  const adminPath = () => execFileSync(gitExe, ['rev-parse', '--absolute-git-dir'], { cwd: linked }).toString().trimEnd();
  const initialAdmin = adminPath();
  const args = bind('linked-1');
  assert.equal(f.save(args, { cwd: linked, input: 'old worktree' }).status, 0);
  git('worktree', 'remove', linked);
  add();
  assert.equal(adminPath(), initialAdmin);
  const stale = f.save(args, { cwd: linked, input: 'new worktree' });
  assert.equal(stale.json.error, 'artifact_attempt_worktree_mismatch', stale.stdout);
  assert.equal(f.save(bind('linked-2'), { cwd: linked, input: 'fresh attempt' }).status, 0);
});

test('same-path replacement of the primary Git repository invalidates a retry', t => {
  const f = fixture(t);
  f.configure('okay');
  const args = [...f.local, ...f.connection];
  const saved = f.save(args, { input: 'original repository' });
  assert.equal(saved.status, 0, saved.stdout);
  renameSync(path.join(f.repo, '.git'), path.join(f.root, 'old-git-dir'));
  execFileSync(gitExe, ['init', '-q'], { cwd: f.repo, windowsHide: true });
  rmSync(f.capture);
  const retried = f.cli('retry', [...args, '--sha256', savedFile(saved).sha256]);
  assert.equal(retried.json.error, 'artifact_attempt_worktree_mismatch', retried.stdout);
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
});

test('different physical directories with only case differing cannot share an attempt', t => {
  const f = fixture(t);
  const directory = path.join(f.root, 'case-sensitive');
  mkdirSync(directory);
  if (process.platform === 'win32') {
    assert.ok(process.env.SystemRoot);
    const probe = spawnSync(path.join(process.env.SystemRoot, 'System32', 'fsutil.exe'),
      ['file', 'setCaseSensitiveInfo', directory, 'enable'], { windowsHide: true });
    if (probe.status !== 0) return t.skip('case-sensitive Windows fixture unavailable');
  }
  const registered = path.join(directory, 'Tree');
  const other = path.join(directory, 'tree');
  mkdirSync(registered);
  try { mkdirSync(other); }
  catch (error) {
    if (isObject(error) && error.code === 'EEXIST') return t.skip('case-sensitive filesystem unavailable');
    throw error;
  }
  for (const cwd of [registered, other]) execFileSync(gitExe, ['init', '-q'], { cwd, windowsHide: true });
  updateLedger(f.ledger, work => {
    assert.ok(work);
    reserve(work, { id: 'case', role: 'parent', agent: 'lead', task: 'case', artifactWorktree: registered });
    return work;
  });
  const args = [...f.local];
  args[args.indexOf('--attempt') + 1] = 'case';
  assert.equal(f.save(args, { cwd: registered, input: 'same physical tree' }).status, 0);
  const cross = f.save(args, { cwd: other, input: 'different physical tree' });
  assert.equal(cross.json.error, 'artifact_attempt_worktree_mismatch', cross.stdout);
});

test('retry cannot send a saved artifact through another config path or binary path', t => {
  const f = fixture(t);
  const input = 'bound to the original Bridge profile';
  f.configure('reject');
  const saved = f.save([...f.local, ...f.connection], { input });
  assert.equal(saved.status, 2, saved.stdout);
  rmSync(f.capture);
  const otherConfig = path.join(f.root, 'different-config.json');
  writeFileSync(otherConfig, JSON.stringify({ repo: f.repo, capture: f.capture, mode: 'okay' }));
  const otherExe = path.join(f.root, 'different-node' + (process.platform === 'win32' ? '.exe' : ''));
  copyFileSync(f.exe, otherExe);
  for (const [flag, other] of [['--bridge-config', otherConfig], ['--bridge-exe', otherExe]]) {
    const connection = [...f.connection];
    connection[connection.indexOf(flag) + 1] = other;
    for (const selector of [['--sha256', savedFile(saved).sha256], []]) {
      const retry = f.cli('retry', [...f.local, ...connection, ...selector]);
      assert.equal(retry.status, 1, retry.stdout);
      assert.equal(retry.json.error, 'artifact_scope_not_found');
      assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
    }
  }
  f.configure('okay');
  const retry = f.cli('retry', [...f.local, ...f.connection]);
  assert.equal(retry.status, 0, retry.stdout);
  assert.deepEqual(retry.json.local, saved.json.local);
});

test('retry recovers a saved artifact after the executable and config become available', t => {
  const f = fixture(t);
  const ownerBin = path.join(f.root, 'owner-bin');
  const exe = path.join(ownerBin, 'owner-node' + (process.platform === 'win32' ? '.exe' : ''));
  const args = [...f.local, '--project', 'sample', '--bridge-exe', exe, '--bridge-config', f.config];
  const input = 'retained until the Bridge is available';

  const saved = f.save(args, { input });
  assert.equal(saved.status, 2, saved.stdout);
  assert.equal(registration(saved).reason, 'bridge_paths_unavailable');
  assert.equal(registration(saved).publication, 'not_attempted');
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });

  mkdirSync(ownerBin);
  copyFileSync(f.exe, exe);
  f.configure('okay');
  const recovered = f.cli('retry', args);
  assert.equal(recovered.status, 0, recovered.stdout);
  assert.deepEqual(recovered.json.local, saved.json.local);
  assert.equal(captured(f.capture).text, input);
});

test('an executable replacement at the same path can register again after a successful retry', t => {
  const f = fixture(t);
  const exe = path.join(f.root, 'owner-node' + (process.platform === 'win32' ? '.exe' : ''));
  const args = [...f.local, '--project', 'sample', '--bridge-exe', exe, '--bridge-config', f.config];
  const input = 'retained across an executable replacement';
  copyFileSync(f.exe, exe);

  const saved = f.save(args, { input });
  assert.equal(saved.status, 2, saved.stdout);
  assert.equal(registration(saved).reason, 'bridge_paths_unavailable');
  assert.equal(registration(saved).publication, 'not_attempted');
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });

  // Observe the selected executable but run the identical stand-in from its stable location.
  // Windows must be able to rename the unused copy below even if the process image stays open.
  const selectedExe = path.join(f.root, 'selected-executable.txt');
  const preload = path.join(f.root, 'observe-executable.mjs');
  writeFileSync(preload, [
    "import childProcess from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const spawn = childProcess.spawnSync;",
    "childProcess.spawnSync = (command, args, options) => {",
    "  if (args?.[0] !== 'register-artifact') return spawn(command, args, options);",
    "  writeFileSync(process.env.HANDOFF_TEST_SELECTED_EXE, command);",
    "  return spawn(process.execPath, args, options);",
    "};",
    "syncBuiltinESMExports();"
  ].join('\n'));
  f.configure('okay');
  const recovered = f.cli('retry', args, {
    nodeArgs: ['--import', pathToFileURL(preload).href],
    env: { ...process.env, HANDOFF_TEST_SELECTED_EXE: selectedExe }
  });
  assert.equal(recovered.status, 0, recovered.stdout);
  assert.equal(registration(recovered).status, 'registered');
  assert.deepEqual(recovered.json.local, saved.json.local);
  assert.equal(readFileSync(selectedExe, 'utf8'), exe);
  assert.equal(captured(f.capture).text, input);

  rmSync(f.capture);
  renameSync(exe, exe + '.old');
  copyFileSync(f.exe, exe);
  assert.notEqual(lstatSync(exe, { bigint: true }).ino, lstatSync(exe + '.old', { bigint: true }).ino);
  const replaced = f.cli('retry', [...args, '--sha256', savedFile(saved).sha256]);
  assert.equal(replaced.status, 0, replaced.stdout);
  assert.equal(registration(replaced).status, 'registered');
  assert.deepEqual(replaced.json.local, saved.json.local);
  assert.equal(captured(f.capture).text, input);
});

test('retry without a digest enumerates only this scope and requires a choice if there are multiple versions', t => {
  const f = fixture(t);
  f.configure('reject');
  const args = [...f.local, ...f.connection];
  const first = 'first published note';
  const second = 'second published note';
  const saved = [first, second].map(input => f.save(args, { input }));
  for (const result of saved) assert.equal(result.status, 2, result.stdout);
  const adjacent = [...args];
  adjacent[adjacent.indexOf('--format') + 1] = 'txt';
  assert.equal(f.save(adjacent, { input: 'separate scope' }).status, 2);
  rmSync(f.capture);
  f.configure('okay');
  function assertAmbiguous() {
    const ambiguous = f.cli('retry', args);
    assert.equal(ambiguous.status, 1, ambiguous.stdout);
    assert.deepEqual(ambiguous.json, {
      error: 'artifact_version_ambiguous', candidate_sha256: [sha256(first), sha256(second)].sort()
    });
    assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
  }
  assertAmbiguous();
  rmSync(savedFile(saved[0]).file);
  assertAmbiguous();
  const chosen = f.cli('retry', [...args, '--sha256', sha256(second)]);
  assert.equal(chosen.status, 0, chosen.stdout);
  assert.equal(savedFile(chosen).sha256, sha256(second));
  assert.equal(captured(f.capture).text, second);
  rmSync(f.capture);
  rmSync(savedFile(saved[1]).file);
  assertAmbiguous();
});

function assertPrivateMarkerOmitted({ stdout, json }: { stdout: string; json: unknown }, privateMarker: string) {
  assert.ok(!stdout.includes(privateMarker), 'the raw report contains private text');
  // Unicode エスケープは復号してから検査する。項目名への混入も調べる。
  function check(value: unknown) {
    if (typeof value === 'string') assert.ok(!value.includes(privateMarker), 'the decoded report contains private text');
    else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        check(key);
        check(child);
      }
    }
  }
  check(json);
}

for (const { name, input, privateMarker } of [
  {
    name: 'UTF-8 text including a BOM and format characters round trips through save and Bridge input',
    input: Buffer.from('\ufeff# 日本語\r\n👩\u200d💻 واژه\u200cها \u200e\r\n'),
    privateMarker: 'واژه\u200cها',
  },
  {
    name: 'private marker survives local save and retry but stays out of reports and grant drafts',
    input: Buffer.from('# report\r\nfictional-private-body-314\r\n'),
    privateMarker: 'fictional-private-body-314',
  },
]) {
  test(name, t => {
    const f = fixture(t);
    assert.ok(input.includes(privateMarker));
    const local = f.save(f.local, { input });
    assert.equal(local.status, 0, local.stdout);
    assert.deepEqual(readFileSync(savedFile(local).file), input);
    assertPrivateMarkerOmitted(local, privateMarker);
    f.configure('reject');
    const args = [...f.local, ...f.connection];
    const rejected = f.save(args, { input });
    assert.equal(rejected.status, 2, rejected.stdout);
    assert.equal(registration(rejected).reason, 'bridge_rejected');
    assert.deepEqual(readFileSync(savedFile(rejected).file), input);
    assertPrivateMarkerOmitted(rejected, privateMarker);
    assert.deepEqual(Buffer.from(captured(f.capture).text), input);
    rmSync(f.capture);
    const retried = f.cli('retry', args);
    assert.equal(retried.status, 2, retried.stdout);
    assert.equal(registration(retried).reason, 'bridge_rejected');
    assertPrivateMarkerOmitted(retried, privateMarker);
    assert.deepEqual(retried.json.local, rejected.json.local);
    assert.deepEqual(Buffer.from(captured(f.capture).text), input);

    const outputs = path.join(f.root, 'outputs-for-review');
    mkdirSync(outputs);
    writeFileSync(path.join(outputs, 'report.md'), input);
    const grant = f.cli('draft-grant', [
      '--root', outputs, '--file', 'report.md', '--id', 'manual-1', ...f.identity
    ]);
    assert.equal(grant.status, 0, grant.stdout);
    assert.equal(grant.json.sha256, sha256(input));
    assertPrivateMarkerOmitted(grant, privateMarker);
  });
}

test('the same specified Windows profile recovers if its missing config is created with different casing',
  { skip: process.platform !== 'win32' }, t => {
    const f = fixture(t);
    const spelled = path.join(f.root, 'owner-settings', 'approved.json');
    const created = path.join(f.root, 'Owner-Settings', 'Approved.json');
    const argsFor = (file: string) => {
      const connection = [...f.connection];
      connection[connection.indexOf('--bridge-config') + 1] = file;
      return [...f.local, ...connection];
    };
    const input = 'keep the original profile spelling';
    const original = f.save(argsFor(spelled), { input });
    assert.equal(original.status, 2, original.stdout);
    assert.equal(registration(original).reason, 'bridge_paths_unavailable');
    mkdirSync(path.dirname(created));
    writeFileSync(created, JSON.stringify({ mode: 'okay', repo: f.repo, capture: f.capture }));
    if (!lstatSync(spelled, { throwIfNoEntry: false })) return t.skip('Windows fixture filesystem distinguishes case');
    const recovered = f.cli('retry', argsFor(spelled));
    assert.equal(recovered.status, 0, recovered.stdout);
    assert.deepEqual(recovered.json.local, original.json.local);
    rmSync(f.capture);
    const differentlySpecified = f.cli('retry', argsFor(created));
    assert.equal(differentlySpecified.json.error, 'artifact_scope_not_found', differentlySpecified.stdout);
    assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
  });

test('Windows empty-version removal accepts only observed progress after EPERM', {
  skip: process.platform !== 'win32'
}, t => {
  const f = fixture(t);
  const input = 'concurrent save';
  const saved = f.save(f.local, { input });
  assert.equal(saved.status, 0, saved.stdout);
  const { file } = savedFile(saved);
  const dir = path.dirname(file);
  const preload = path.join(f.root, 'removal.cjs');
  writeFileSync(preload, [
    "const fs = require('node:fs');",
    "const remove = fs.rmdirSync;",
    "fs.rmdirSync = target => {",
    "  if (target !== process.env.VERSION_DIR) return remove(target);",
    "  const outcome = process.env.OUTCOME;",
    "  if (outcome === 'removed') remove(target);",
    "  if (outcome === 'published' || outcome === 'different') {",
    "    fs.writeFileSync(process.env.VERSION_FILE, outcome === 'published' ? process.env.BODY : 'other');",
    "  }",
    "  throw Object.assign(new Error(), { code: 'EPERM' });",
    "};",
    "require('node:module').syncBuiltinESMExports();"
  ].join('\n'));
  for (const outcome of ['removed', 'published', 'different', 'denied']) {
    rmSync(file);
    const result = f.save(f.local, {
      input, nodeArgs: ['--require', preload],
      env: { ...process.env, VERSION_DIR: dir, VERSION_FILE: file, BODY: input, OUTCOME: outcome }
    });
    if (outcome === 'denied') {
      assert.equal(result.status, 1);
      assert.equal(result.json.error, 'artifact_operation_failed');
      assert.deepEqual(readdirSync(dir), []);
    } else if (outcome === 'different') {
      assert.equal(result.status, 1);
      assert.equal(result.json.error, 'saved_bytes_mismatch');
      assert.equal(readFileSync(file, 'utf8'), 'other');
    } else {
      assert.equal(result.status, 0, result.stdout);
      assert.deepEqual(result.json.local, saved.json.local);
      assert.equal(readFileSync(file, 'utf8'), input);
      assert.equal(lstatSync(file).nlink, 1);
    }
  }
});

test('retry identifies an incomplete version and save recovers an empty directory without removing other entries', t => {
  const f = fixture(t);
  f.configure('okay');
  const args = [...f.local, ...f.connection];
  const input = 'interrupted artifact directory';
  const saved = f.save(args, { input });
  assert.equal(saved.status, 0, saved.stdout);
  const dir = path.dirname(savedFile(saved).file);
  rmSync(savedFile(saved).file);
  rmSync(f.capture);
  for (const selector of [[], ['--sha256', sha256(input)]]) {
    const result = f.cli('retry', [...args, ...selector]);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.json.error, 'artifact_version_incomplete');
  }
  const marker = path.join(dir, 'keep.txt');
  writeFileSync(marker, 'operator data');
  const incomplete = f.save(args, { input });
  assert.equal(incomplete.status, 1, incomplete.stdout);
  assert.equal(incomplete.json.error, 'artifact_version_incomplete');
  assert.equal(readFileSync(marker, 'utf8'), 'operator data');
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
  rmSync(marker);
  const recovered = f.save(args, { input });
  assert.equal(recovered.status, 0, recovered.stdout);
  assert.deepEqual(recovered.json.local, saved.json.local);
  assert.equal(readFileSync(savedFile(saved).file, 'utf8'), input);

  const elsewhere = path.join(f.root, 'version-with-content');
  renameSync(dir, elsewhere);
  symlinkSync(elsewhere, dir, 'junction');
  rmSync(f.capture);
  const linked = f.save(args, { input });
  assert.equal(linked.status, 1, linked.stdout);
  assert.equal(linked.json.error, 'artifact_version_invalid');
  assert.ok(lstatSync(dir).isSymbolicLink());
  assert.equal(readFileSync(path.join(elsewhere, 'artifact.md'), 'utf8'), input);
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
});

test('linked or non-directory ancestors are rejected before any descendant is accessed', t => {
  const f = fixture(t);
  const real = path.join(f.root, 'real');
  const linked = path.join(f.root, 'junction');
  const regular = path.join(f.root, 'regular');
  mkdirSync(path.join(real, 'nested'), { recursive: true });
  writeFileSync(regular, 'parent must be a directory');
  symlinkSync(real, linked, 'junction');
  const artifactRoot = path.join(f.ledger, 'artifacts');
  const preload = path.join(f.root, 'guard-access.mjs');
  writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import child from 'node:child_process';",
    "import path from 'node:path';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const forbidden = ' + JSON.stringify([linked, regular]) + ';',
    'if (process.env.HANDOFF_TEST_NO_STORE === "1") forbidden.push(' + JSON.stringify(artifactRoot) + ');',
    "function guard(fn, includeSelf = false) {",
    "  return (file, ...args) => {",
    "    if (typeof file === 'string' && forbidden.some(root =>",
    "      path.resolve(file).startsWith(root + path.sep) || (includeSelf && path.resolve(file) === root))) {",
    "      process.exit(91);",
    "    }",
    "    return fn(file, ...args);",
    "  };",
    "}",
    "for (const key of ['lstatSync','readFileSync','mkdirSync','opendirSync']) fs[key] = guard(fs[key]);",
    "fs.realpathSync.native = guard(fs.realpathSync.native, true);",
    "if (process.env.HANDOFF_TEST_NO_GIT === '1') child.execFileSync = () => process.exit(92);",
    "syncBuiltinESMExports();"
  ].join('\n'));
  function launch(args: string[], { input, noGit = false, noStore = false, cwd = f.repo }: {
    input?: string; noGit?: boolean; noStore?: boolean; cwd?: string;
  } = {}) {
    const result = spawnSync(f.exe, ['--import', pathToFileURL(preload).href, ...args], {
      cwd, input, env: {
        ...process.env, HANDOFF_TEST_NO_GIT: noGit ? '1' : '0', HANDOFF_TEST_NO_STORE: noStore ? '1' : '0'
      },
      encoding: 'utf8', timeout: 15000
    });
    assert.ifError(result.error);
    assert.ok(result.status !== 91 && result.status !== 92, 'unexpected descendant lookup or Git launch: ' + result.status);
    return { status: result.status, json: jsonObject(result.stdout) };
  }
  for (const root of [linked, regular]) {
    const reason = root === linked ? 'linked_path' : 'directory_required';
    const nested = path.join(root, 'nested');
    const candidates = launch([script, 'candidates', '--root', nested]);
    assert.equal(candidates.status, 1);
    assert.equal(candidates.json.error, reason);
    const wrongLedger = [...f.local];
    wrongLedger[wrongLedger.indexOf('--ledger') + 1] = nested;
    const save = launch([script, 'save', ...wrongLedger], { input: 'example' });
    assert.equal(save.status, 1);
    assert.equal(save.json.error, reason);
  }

  const fileURL = new URL('../scripts/lib/work.mjs', import.meta.url).href;
  const operation = [
    'const { updateLedger, newWork, reserve } = await import(' + JSON.stringify(fileURL) + ');',
    'const [ledger, worktree] = process.argv.slice(1);',
    "try { updateLedger(ledger, previous => { const work = previous ?? newWork('other');",
    "  reserve(work, { id:'other', role:'parent', agent:'lead', task:'other', artifactWorktree:worktree }); return work;",
    "}); console.log('{}'); } catch(error) { console.log(JSON.stringify({ error: error.message })); process.exitCode = 1; }"
  ].join('\n');
  const checkReserve = (ledger: string, worktree: string) => launch(
    ['--input-type=module', '-e', operation, ledger, worktree], { noGit: true });
  assert.equal(checkReserve(path.join(linked, 'new-ledger'), f.repo).json.error, 'linked_path');
  assert.equal(checkReserve(f.ledger, path.join(linked, 'nested')).json.error, 'linked_path');

  const linkedMarker = path.join(f.root, 'gitdir-test');
  mkdirSync(linkedMarker);
  writeFileSync(path.join(linkedMarker, '.git'), 'gitdir: ' + path.join(linked, 'nested') + '\n');
  assert.equal(checkReserve(f.ledger, linkedMarker).json.error, 'linked_path');
  const linkedCommon = path.join(f.root, 'commondir-test');
  const customGit = path.join(linkedCommon, '.git');
  mkdirSync(customGit, { recursive: true });
  writeFileSync(path.join(customGit, 'commondir'), path.relative(customGit, path.join(linked, 'nested')) + '\n');
  assert.equal(checkReserve(f.ledger, linkedCommon).json.error, 'linked_path');

  f.configure('okay');
  for (const flag of ['--bridge-exe', '--bridge-config']) {
    const connection = [...f.connection];
    connection[connection.indexOf(flag) + 1] = path.join(linked, 'nested', 'bridge.exe');
    const save = launch([script, 'save', ...f.local, ...connection, '--sha256', sha256('sample only')], { input: 'sample only' });
    assert.equal(save.status, 2);
    assert.equal(registration(save).reason, 'bridge_paths_unavailable');
  }

  renameSync(artifactRoot, path.join(f.root, 'saved-artifacts'));
  symlinkSync(real, artifactRoot, 'junction');
  const storage = launch([script, 'save', ...f.local], { input: 'sample only', noStore: true });
  assert.equal(storage.status, 1);
  assert.equal(storage.json.error, 'artifact_scope_invalid');
  assert.deepEqual(readdirSync(real), ['nested']);
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });
});

test('linked worktree reservations and saves require the Git administration back-pointer', t => {
  const f = fixture(t);
  const git = (...args: string[]) => execFileSync(gitExe, args, { cwd: f.repo, windowsHide: true, encoding: 'utf8' });
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
  const addUsage = spawnSync(gitExe, ['worktree', 'add', '-h'], { cwd: f.repo, encoding: 'utf8', windowsHide: true });
  assert.ifError(addUsage.error);
  const modernGit = (addUsage.stdout + addUsage.stderr).includes('relative-paths');
  for (const mode of modernGit ? ['absolute', 'relative'] : ['absolute']) {
    const linked = path.join(f.root, mode + '-checkout');
    const options = mode === 'relative' ? ['--relative-paths'] : [];
    git('worktree', 'add', '-q', '--detach', ...options, linked, 'HEAD');
    const admin = git('-C', linked, 'rev-parse', '--absolute-git-dir').trimEnd();
    const pointer = path.join(admin, 'gitdir');
    const original = readFileSync(pointer, 'utf8');
    assert.equal(path.isAbsolute(original.trimEnd()), mode === 'absolute');
    const attempt = mode + '-trial';
    function bind(id: string, root: string) {
      return updateLedger(f.ledger, work => {
        assert.ok(work);
        reserve(work, { id, role: 'parent', agent: 'lead', task: id, artifactWorktree: root });
        settle(work, id, 'completed');
        return work;
      });
    }
    bind(attempt, linked);
    const local = [...f.local];
    local[local.indexOf('--attempt') + 1] = attempt;
    assert.equal(f.save(local, { cwd: linked, input: 'registered worktree' }).status, 0);

    const copy = path.join(f.root, mode + '-copy');
    mkdirSync(copy);
    const copyMarker = path.join(copy, '.git');
    // Preserve the copied worktree's forward pointer to the same administration directory.
    writeFileSync(copyMarker, 'gitdir: ' + (mode === 'relative' ? path.relative(copy, admin) : admin) + '\n');
    assert.throws(() => bind(mode + '-copy-reservation', copy), /unregistered Git worktree/);
    assert.equal(f.save(local, { cwd: copy, input: 'unregistered copy' }).status, 1);
    writeFileSync(pointer, (mode === 'relative' ? path.relative(admin, copyMarker) : copyMarker) + '\n');
    const stale = f.save(local, { cwd: linked, input: 'registration drift' });
    assert.equal(stale.status, 1, stale.stdout);
    writeFileSync(pointer, original);
    assert.equal(f.save(local, { cwd: linked, input: 'registered worktree' }).status, 0);
  }
});

test('registration binds the full stdin body to its declared digest before writing or sending', t => {
  const f = fixture(t);
  f.configure('okay');
  const args = [...f.local, ...f.connection];
  const body = Buffer.from('complete text with a UTF-8 tail 日本語\n');
  const digest = sha256(body);
  const absent = f.cli('save', args, { input: body });
  assert.equal(absent.status, 1, absent.stdout);
  assert.equal(absent.json.error, 'publication_sha256_required');
  const wrong = f.cli('save', [...args, '--sha256', 'invalid'], { input: body });
  assert.equal(wrong.status, 1, wrong.stdout);
  assert.equal(wrong.json.error, 'invalid_sha256');
  for (const input of ['complete text', 'a different valid UTF-8 body']) {
    const rejected = f.cli('save', [...args, '--sha256', digest], { input });
    assert.equal(rejected.status, 1, rejected.stdout);
    assert.equal(rejected.json.error, 'input_sha256_mismatch');
  }
  const empty = f.cli('save', [...args, '--sha256', sha256('')], { input: '' });
  assert.equal(empty.status, 1, empty.stdout);
  assert.equal(empty.json.error, 'invalid_text');
  assert.throws(() => readdirSync(path.join(f.ledger, 'artifacts')), { code: 'ENOENT' });
  assert.throws(() => readFileSync(f.capture), { code: 'ENOENT' });

  const accepted = f.cli('save', [...args, '--sha256', digest], { input: body });
  assert.equal(accepted.status, 0, accepted.stdout);
  assert.deepEqual(readFileSync(savedFile(accepted).file), body);
  assert.deepEqual(Buffer.from(captured(f.capture).text), body);
  rmSync(f.capture);
  f.configure('reject');
  const denied = f.cli('save', [...args, '--sha256', digest], { input: body });
  assert.equal(denied.status, 2, denied.stdout);
  assert.equal(registration(denied).reason, 'bridge_rejected');
  assert.deepEqual(denied.json.local, accepted.json.local);
  assert.deepEqual(readFileSync(savedFile(denied).file), body);

  const localMismatch = f.cli('save', [...f.local, '--sha256', digest], { input: 'valid prefix' });
  assert.equal(localMismatch.json.error, 'input_sha256_mismatch');
  const local = f.cli('save', f.local, { input: 'local text' });
  assert.equal(local.status, 0, local.stdout);
  assert.equal(registration(local).status, 'not_requested');
});

test('the documented PowerShell sender keeps each conversion and handoff independent', t => {
  const f = fixture(t);
  const probe = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()']);
  if (isObject(probe.error) && probe.error.code === 'ENOENT') return t.skip('PowerShell is unavailable');
  assert.ifError(probe.error);
  assert.equal(probe.status, 0);
  f.configure('small-receipt');
  const ledger = path.join(f.root, 'documentation-ledger');
  updateLedger(ledger, () => {
    const work = newWork('sample-work');
    reserve(work, { id: 'report-1', role: 'parent', agent: 'lead', artifactWorktree: f.repo });
    return work;
  });

  const guide = readFileSync(new URL('../docs/artifact-handoff.md', import.meta.url), 'utf8');
  const fence = '\x60'.repeat(3);
  const opening = new RegExp(fence + 'powershell\\r?\\n(?=function Invoke-ArtifactSave)');
  const block = guide.split(opening)[1]?.split(fence)[0];
  assert.ok(block, 'artifact-handoff.md PowerShell function must be executable as documented');
  const harness = path.join(f.root, 'script with spaces');
  mkdirSync(path.join(harness, 'scripts'), { recursive: true });
  const starts = path.join(f.root, 'starts.txt');
  writeFileSync(path.join(harness, 'scripts', 'artifact-handoff.mjs'), [
    "import { appendFileSync } from 'node:fs';",
    "appendFileSync(process.env.HANDOFF_TEST_STARTS, 'start\\n');",
    "await import(" + JSON.stringify(pathToFileURL(script).href) + ");"
  ].join('\n'));
  const example = path.join(f.root, 'verify-guide.ps1');
  writeFileSync(example, [
    "$ErrorActionPreference = 'Continue'",
    '$harness = $env:HANDOFF_TEST_HARNESS',
    '$ledger = $env:HANDOFF_TEST_LEDGER',
    '$bridgeExe = $env:HANDOFF_TEST_EXE',
    '$bridgeConfig = $env:HANDOFF_TEST_CONFIG',
    "$projectId = 'sample'",
    "$draft = 'first body'",
    block,
    "function Assert-Result($condition, $message) { if (!$condition) { throw $message } }",
    "Assert-Result ($handoffResult.ExitCode -eq 0) 'first save failed'",
    "$bytes = [Text.Encoding]::UTF8.GetBytes('stale script-scope bytes')",
    'Remove-Item -LiteralPath $env:HANDOFF_TEST_CAPTURE',
    'foreach ($bad in @([string][char]0xd800, ("x" * 1MB))) {',
    '    $handoffResult = Invoke-ArtifactSave -EntryPoint $handoff -Text $bad -Options $saveOptions',
    "    Assert-Result ($handoffResult.ExitCode -eq 1 -and $null -eq $handoffResult.CliExitCode) 'invalid input reached CLI'",
    "    Assert-Result (!(Test-Path -LiteralPath $env:HANDOFF_TEST_CAPTURE)) 'stale text reached Bridge'",
    "    Assert-Result (@(Get-Content -LiteralPath $env:HANDOFF_TEST_STARTS).Count -eq 1) 'unexpected process startup'",
    '}',
    "$draft = ('a' * 32765) + [char]0x3042",
    '$handoffResult = Invoke-ArtifactSave -EntryPoint $handoff -Text $draft -Options $saveOptions',
    "Assert-Result ($handoffResult.ExitCode -eq 0 -and $handoffResult.CliExitCode -eq 0) 'second save failed'",
    "Assert-Result (@(Get-Content -LiteralPath $env:HANDOFF_TEST_STARTS).Count -eq 2) 'unexpected process count'",
    "Assert-Result ((Get-Content -LiteralPath $env:HANDOFF_TEST_CAPTURE -Raw | ConvertFrom-Json).text -ceq $draft) 'send altered the draft'",
    'Remove-Item -LiteralPath $env:HANDOFF_TEST_CAPTURE',
    '$handoffResult = Invoke-ArtifactSave -EntryPoint $handoff -Text ([string][char]0xdc00) -Options $saveOptions',
    "Assert-Result ($handoffResult.ExitCode -eq 1 -and $null -eq $handoffResult.CliExitCode -and $handoffResult.Reason -eq 'invalid_utf16') 'invalid UTF-16 reused state'",
    "Assert-Result (!(Test-Path -LiteralPath $env:HANDOFF_TEST_CAPTURE)) 'second stale text reached Bridge'",
    "Assert-Result (@(Get-Content -LiteralPath $env:HANDOFF_TEST_STARTS).Count -eq 2) 'unexpected process startup'",
    "Write-Output 'guide-sender-verified'"
  ].join('\n'));
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', example], {
    cwd: f.repo, encoding: 'utf8', timeout: 30000, env: {
      ...process.env, HANDOFF_TEST_HARNESS: harness, HANDOFF_TEST_LEDGER: ledger, HANDOFF_TEST_EXE: f.exe,
      HANDOFF_TEST_CONFIG: f.config, HANDOFF_TEST_CAPTURE: f.capture, HANDOFF_TEST_STARTS: starts
    }
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /guide-sender-verified/);
  assert.match(result.stdout, /"bytes":32768/);
});

test('a lost receipt reports an unconfirmed publication after the Bridge may have written it', t => {
  const f = fixture(t);
  const input = 'the Bridge writes before its receipt';
  f.configure('lost');
  const rejected = f.save([...f.local, ...f.connection], { input });
  assert.equal(rejected.status, 2, rejected.stdout);
  assert.deepEqual(rejected.json.registration, {
    status: 'failed', project_id: 'sample', reason: 'bridge_process_error', publication: 'unconfirmed'
  });
  assert.equal(captured(f.capture).text, input);
  assert.ok(!rejected.stdout.includes('raw-child-output'));

  const preload = path.join(f.root, 'short-timeout.mjs');
  writeFileSync(preload, [
    "import child from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const original = child.spawnSync;",
    "child.spawnSync = (exe, args, options) => original(exe, args, { ...options, timeout: 1500 });",
    "syncBuiltinESMExports();"
  ].join('\n'));
  f.configure('timeout');
  rmSync(f.capture);
  const timed = f.save([...f.local, ...f.connection], { input, nodeArgs: ['--import', pathToFileURL(preload).href] });
  assert.equal(timed.status, 2, timed.stdout);
  assert.deepEqual(timed.json.registration, {
    status: 'failed', project_id: 'sample', reason: 'bridge_timeout', publication: 'unconfirmed'
  });
  assert.equal(captured(f.capture).text, input);
  f.configure('okay');
  const recovered = f.cli('retry', [...f.local, ...f.connection, '--sha256', savedFile(timed).sha256]);
  assert.equal(recovered.status, 0, recovered.stdout);
  assert.deepEqual(recovered.json.local, timed.json.local);
});

test('a linked local home is used for containment without allowing a linked candidate root', t => {
  const f = fixture(t);
  const parent = path.join(f.root, 'physical-parent');
  const physical = path.join(parent, 'physical-home');
  const linked = path.join(f.root, 'home-junction');
  const outputs = path.join(f.root, 'owner-outputs');
  mkdirSync(physical, { recursive: true });
  mkdirSync(outputs);
  symlinkSync(physical, linked, 'junction');
  writeFileSync(path.join(outputs, 'candidate.md'), 'approved candidate');
  const env = { ...process.env, [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: linked };
  const candidates = f.cli('candidates', ['--root', outputs], { env });
  assert.equal(candidates.status, 0, candidates.stdout);
  assert.deepEqual(candidates.json.candidates, [{ file: 'candidate.md', bytes: 18 }]);
  const grant = f.cli('draft-grant', ['--root', outputs, '--file', 'candidate.md', '--id', 'review-grant', ...f.identity], { env });
  assert.equal(grant.status, 0, grant.stdout);
  assert.equal(grant.json.sha256, sha256('approved candidate'));
  for (const location of [linked, physical, parent, path.parse(outputs).root]) {
    assert.equal(f.cli('candidates', ['--root', location], { env }).status, 1);
    assert.equal(f.cli('draft-grant', ['--root', location, '--file', 'candidate.md', '--id', 'review-grant', ...f.identity], { env }).status, 1);
  }
});
