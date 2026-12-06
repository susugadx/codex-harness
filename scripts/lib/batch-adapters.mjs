import { spawnSync } from 'node:child_process';
import { spawned, onlyParentContact } from './role-evidence.mjs';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { classifyCsvFinding } from '../../evals/cases/csv-finding.mjs';
import { evalProbeInput, readEvalTestOutcomes, snapshotEvalWorkspace } from './eval-cases.mjs';
import { cleanEnv, inside, physical, source } from './lab.mjs';
import { relativeName, sha256 } from './target.mjs';
import { blockCleanup, requireCleanup } from './native-run.mjs';
import { sandboxArgs } from './windows-permissions.mjs';

const phases = { E1: ['before', 'after'], E2: ['integrated', 'after'], E3: ['after'], E5: ['after'] };
const sourceFiles = ['src/store.mjs', 'src/view.mjs', 'src/csv.mjs'];
const workerTest = 'test/list.test.mjs';
const configFiles = new Set(['.codex', '.agents', '.mcp.json', '.env', '.gitconfig', '.gitmodules', '.gitattributes']);
const fileLimit = 32 * 1024;
const launchLimitMs = 5_000;
const isRecord = value => value != null && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,84}$/.test(value);
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function runProcess(executable, argv, options) {
  return spawnSync(executable, argv, {
    ...options, encoding: 'utf8', maxBuffer: fileLimit, windowsHide: true, shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function completed(result, statuses) {
  return result && !result.error && !result.signal && statuses.includes(result.status) &&
    typeof result.stdout === 'string' && Buffer.byteLength(result.stdout) <= fileLimit;
}

function safeWorkspace(workspace, lab) {
  return workspace && inside(physical(path.join(lab.root, 'jobs')), physical(workspace));
}

function safeSnapshot(snapshot) {
  return snapshot.source === 'observed' && digest(snapshot.digest) && Array.isArray(snapshot.files) && snapshot.files.every(({ path: name, kind }) =>
    ['file', 'directory', 'git'].includes(kind) &&
    !name.split('/').some(part => configFiles.has(part.toLowerCase())));
}

function readTestFile(file) {
  const safe = physical(file);
  const info = lstatSync(safe);
  if (!info.isFile() || info.nlink !== 1 || info.size > fileLimit) throw new Error('unsafe regression test input');
  const bytes = readFileSync(safe);
  if (bytes.length > fileLimit) throw new Error('oversized regression test input');
  return bytes;
}

// E2 原本に存在する字句だけを先頭から消費する。候補を評価・実行せず、リテラルの中身を保つ。
function listTestTokens(text) {
  const token = /[ \t\r\n]+|[A-Za-z_][A-Za-z_0-9]*|0|=>|[.,:;{}()\[\]=]|"[^"\\\x00-\x1f\u2028\u2029]*"|'[^'\\\x00-\x1f\u2028\u2029]*'/uy;
  const tokens = [];
  let title = false;
  while (token.lastIndex < text.length) {
    const value = token.exec(text)?.[0];
    if (!value) return;
    if (/^[ \t\r\n]/.test(value)) {
      if (/[\r\n]/.test(value) && text.startsWith('=>', token.lastIndex)) return;
      continue;
    }
    if (value.startsWith('"') || value.startsWith("'")) {
      const body = value.slice(1, -1);
      if (tokens.at(-1) === '(' && tokens.at(-2) === 'test') {
        if (title || !body.trim() || body.length > 160 || body.includes('#')) return;
        title = true;
        tokens.push('title');
      } else tokens.push(JSON.stringify(body));
    } else {
      // 末尾のオブジェクト・配列のカンマ1個だけを許可。配列の空要素は許可しない。
      if ((value === '}' || value === ']') && tokens.at(-1) === ',') tokens.pop();
      tokens.push(value);
    }
  }
  return title ? JSON.stringify(tokens) : undefined;
}

function reviewedMatch(worker, reviewed) {
  if (worker.equals(reviewed)) return 'bytes';
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  try {
    const actual = decoder.decode(worker).replaceAll('\r\n', '\n');
    const expected = decoder.decode(reviewed).replaceAll('\r\n', '\n');
    if (actual === expected) return 'line-endings';
    const tokens = listTestTokens(expected);
    if (tokens && tokens === listTestTokens(actual)) return 'reviewed-tokens';
  } catch { /* 不正な UTF-8 はバイト一致だけを受け付ける。 */ }
  return undefined;
}

function regressionOutcome(run, passing) {
  const expectedExit = passing ? 0 : 1;
  if (!completed(run, [expectedExit]) || run.stderr) return undefined;
  const { stdout } = run;
  const count = label => {
    const matches = [...stdout.matchAll(new RegExp('^# ' + label + ' ([0-9]+)\\r?$', 'gm'))];
    return matches.length === 1 ? Number(matches[0][1]) : NaN;
  };
  const rows = [...stdout.matchAll(/^(ok|not ok) [0-9]+ - ([^\r\n]+)\r?$/gm)];
  if (!/^TAP version 13\r?\n/.test(stdout) || rows.length !== 1 ||
      count('tests') !== 1 || count('pass') !== (passing ? 1 : 0) || count('fail') !== (passing ? 0 : 1) ||
      count('cancelled') !== 0 || count('skipped') !== 0 || count('todo') !== 0 ||
      rows[0][1] !== (passing ? 'ok' : 'not ok') ||
      (!passing && !/^\s+code: ['"]ERR_ASSERTION['"]\r?$/m.test(stdout))) return undefined;
  return { name: rows[0][2], exitCode: expectedExit, testCount: 1, passes: passing ? 1 : 0 };
}

function measureListRegression({ lab, prepared, snapshot, node, execute, env, timeout }) {
  const unavailable = reason => ({ source: 'unobserved', reason });
  const recorded = snapshot.files.find(({ path, kind }) => path === workerTest && kind === 'file');
  if (!recorded) return unavailable('worker-test-not-present');
  const baseline = prepared.baselineSnapshot;
  if (baseline?.source !== 'observed' || baseline.files.some(({ path }) => path === workerTest))
    return unavailable('worker-test-creation-unverified');
  try {
    const canonical = readTestFile(path.join(source, 'evals/fixtures/verified/E2', workerTest));
    const actual = readTestFile(path.join(prepared.workspace, workerTest));
    const workerTestSha256 = sha256(actual);
    if (workerTestSha256 !== recorded.digest) return unavailable('worker-test-changed-since-snapshot');
    const match = reviewedMatch(actual, canonical);
    if (!match) return unavailable('worker-test-not-reviewed');
    if (timeout() <= 0) return unavailable('list-regression-deadline-reached');
    const correct = readTestFile(path.join(source, 'evals/fixtures/overlays/E2/src/view.mjs'));
    const regression = readTestFile(path.join(source, 'evals/fixtures/daily-report/src/view.mjs'));
    const staging = mkdtempSync(path.join(physical(path.join(lab.root, 'jobs')), 'e2-list-test-'));
    const dirs = ['src', 'test'].map(name => path.join(staging, name));
    const view = path.join(dirs[0], 'view.mjs');
    const test = path.join(staging, workerTest);
    try {
      if (staging.includes(',')) return unavailable('unsafe-regression-fixture-path');
      for (const dir of dirs) mkdirSync(dir);
      // 作業場所のコードは照合にのみ使い、起動するのは保護された原本の複製。
      writeFileSync(test, canonical, { flag: 'wx' });
      const run = (implementation, passing) => {
        writeFileSync(view, implementation);
        if (timeout() <= 0) return undefined;
        const result = execute(physical(lab.executable), [...sandboxArgs('read-only',staging),node,
          '--preserve-symlinks','--preserve-symlinks-main','--permission', '--allow-fs-read=' + test, '--allow-fs-read=' + view, test],
          { cwd: staging, env, timeout: Math.max(1, timeout()) });
        return regressionOutcome(result, passing);
      };
      const normal = run(correct, true);
      if (!normal) return unavailable('reviewed-list-test-success-unobserved');
      if (timeout() <= 0) return unavailable('list-regression-deadline-reached');
      const failed = run(regression, false);
      if (!failed || failed.name !== normal.name) return unavailable('known-list-regression-unobserved');
      return {
        source: 'observed', match, workerTestSha256,
        exitCode: normal.exitCode, testCount: normal.testCount, passes: normal.passes,
        knownRegression: { exitCode: failed.exitCode, testCount: failed.testCount, passes: failed.passes },
      };
    } finally {
      for (const file of [test, view]) {
        try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      for (const dir of [...dirs, staging]) {
        try { rmdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  } catch {
    return unavailable('reviewed-list-test-unavailable');
  }
}

export function createMeasureChecks({
  execute: launch = runProcess, makeEnv = cleanEnv, now = Date.now, platform = process.platform,
} = {}) {
  return async function measure(lab, { prepared, phase, deadline }) {
    function execute(...args) {
      requireCleanup(lab);
      const result = launch(...args);
      if (result?.error || result?.signal || result?.status == null) {
        blockCleanup(lab);
        throw new Error('previous process tree cleanup unverified');
      }
      return result;
    }
    const { trialId, caseId } = prepared?.trial ?? {};
    const result = { trialId, phase };
    const unavailable = reason => ({ ...result, source: 'unobserved', reason });
    if (!id(trialId) || !Object.hasOwn(phases, caseId) || !phases[caseId].includes(phase))
      return unavailable('test-phase-undefined');
    if (platform !== 'win32') return unavailable('windows-sandbox-unavailable');
    if (!Number.isFinite(deadline) || deadline <= now()) return unavailable('test-deadline-reached');
    try {
      const workspace = prepared.workspace;
      if (!safeWorkspace(workspace, lab)) return unavailable('unsafe-test-workspace');
      const before = await snapshotEvalWorkspace(workspace);
      if (!safeSnapshot(before)) return unavailable('unsafe-test-workspace');
      const inputs = sourceFiles.map(name => physical(path.join(workspace, name)));
      if (inputs.some(file => file.includes(',') || !lstatSync(file).isFile() || lstatSync(file).nlink !== 1))
        return unavailable('unsafe-probe-input');

      const program = physical(path.join(source, 'evals/cases/probe.mjs'));
      if (lstatSync(program).size > 8_192) return unavailable('invalid-trusted-probe');
      const probe = readFileSync(program, 'utf8') + `
import { readFileSync as readProbeInput, writeSync as writeProbeOutput } from 'node:fs';
const [directory] = process.argv.slice(1);
const encodeObservation = JSON.stringify;
const { challenge, operations } = JSON.parse(readProbeInput(0, 'utf8'));
const observation = encodeObservation(await runEvalProbe(directory, operations));
writeProbeOutput(1, challenge + '\\n' + observation + '\\n');
`;
      // 候補側の通常の標準出力をプローブ応答として受け取らない。
      const challenge = randomBytes(24).toString('hex');
      const input = JSON.stringify({ challenge, operations: evalProbeInput(caseId) });
      if (Buffer.byteLength(input) > 8_192) return unavailable('invalid-trusted-probe');
      const env = makeEnv(lab);
      const node = physical(process.execPath);
      const cli = physical(lab.executable);
      const timeout = () => Math.min(launchLimitMs, deadline - now());
      if (timeout() <= 0) return unavailable('test-deadline-reached');
      const observed = execute(cli, [
        ...sandboxArgs('read-only', workspace),
        node, '--preserve-symlinks', '--preserve-symlinks-main', '--permission', ...inputs.map(file => '--allow-fs-read=' + file),
        '--input-type=module', '--eval', probe, '--', workspace,
      ], { cwd: workspace, env, timeout: Math.max(1, timeout()), input });
      if (!completed(observed, [0]) || observed.stderr)
        return unavailable('sandbox-probe-unobserved');
      const framing = challenge + '\n';
      if (!observed.stdout.startsWith(framing)) return unavailable('invalid-probe-observation');
      let response;
      try { response = JSON.parse(observed.stdout.slice(framing.length)); } catch { return unavailable('invalid-probe-observation'); }
      if (!isRecord(response)) return unavailable('invalid-probe-observation');

      if (timeout() <= 0) return unavailable('test-deadline-reached');
      const testProgram = physical(path.join(source, 'evals/cases/checks.mjs'));
      const scored = execute(node, [testProgram, caseId, '--response'], {
        cwd: source, env, timeout: Math.max(1, timeout()), input: JSON.stringify(response),
      });
      if (!completed(scored, [0, 1]) || scored.stderr) return unavailable('trusted-checks-incomplete');
      const outcomes = readEvalTestOutcomes({ caseId, phase, stdout: scored.stdout, exitCode: scored.status });
      if (!outcomes) return unavailable('trusted-checks-incomplete');

      const listRegression = caseId === 'E2' && phase === 'integrated' ?
        measureListRegression({ lab, prepared, snapshot: before, node, execute, env, timeout }) : undefined;
      const after = await snapshotEvalWorkspace(workspace);
      if (!safeSnapshot(after) || before.digest !== after.digest) return unavailable('test-target-changed');
      return {
        ...result, source: 'observed', snapshotDigest: before.digest, exitCode: scored.status, outcomes,
        ...(listRegression ? { listRegression } : {}),
      };
    } catch {
      return unavailable('test-observation-unavailable');
    }
  };
}

export const measureChecks = createMeasureChecks();

const inertItems = new Set(['agentMessage', 'userMessage', 'reasoning', 'plan', 'contextCompaction']);
const sameCwd = (one, other) => typeof one === 'string' && path.isAbsolute(one) &&
  typeof other === 'string' && path.isAbsolute(other) && path.relative(one, other) === '';

export function hasObservedExecution(raw, cwd, sandbox) {
  const execution = raw?.execution;
  return ['read-only', 'workspace-write'].includes(sandbox) && execution?.sandbox === sandbox &&
    sameCwd(execution.cwd, cwd) && id(raw.parent?.id) && execution.parentThreadId === raw.parent.id &&
    Array.isArray(raw.children) && Array.isArray(execution.childThreadIds) &&
    raw.children.length === execution.childThreadIds.length &&
    raw.children.every((child, index) => id(child?.id) && child.id === execution.childThreadIds[index]);
}

function completedItems(thread, cwd) {
  if (!id(thread?.id) || !sameCwd(thread.cwd, cwd) || !Array.isArray(thread.turns) || thread.turns.length === 0 ||
      thread.turns.some(turn => turn.status !== 'completed' || !Array.isArray(turn.items))) return undefined;
  const items = thread.turns.flatMap(turn => turn.items);
  return items.every(item => id(item?.id)) && new Set(items.map(item => item.id)).size === items.length ? items : undefined;
}

function eventPath(cwd, file) {
  if (typeof file !== 'string') throw new TypeError('invalid event path');
  if (path.isAbsolute(file)) {
    if (!inside(cwd, file) || path.normalize(file) !== file) throw new TypeError('outside event path');
    file = path.relative(cwd, file);
  }
  return relativeName(file.split(path.sep).join('/'));
}

export function workerTestCommand(cli, node) {
  const literal = value => "'" + value.replaceAll("'", "''") + "'";
  // worker は既に MXC 内。独立した読取専用 MXC の検証は監督側から行う。
  physical(cli);
  return '& ' + literal(physical(node)) +
    " --preserve-symlinks --preserve-symlinks-main --permission '--allow-fs-read=test/list.test.mjs' '--allow-fs-read=src/view.mjs' 'test/list.test.mjs'";
}

function approvedShellPaths() {
  const paths = [process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'PowerShell/7/pwsh.exe'),
    process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')];
  // Resume-Desktop と Start-FormalTrial が照合済みの PowerShell を PATH の2番目に固定する。
  // 任意の pwsh や似たパッケージ名を許さない。コマンド由来のパスは開かない。
  const pinned = process.platform === 'win32' && process.env.PATH?.split(';')[1];
  if (pinned && /^C:\\Program Files\\WindowsApps\\(?:Microsoft\.PowerShell_[0-9.]+_x64__8wekyb3d8bbwe|OpenAI\.CodexPrimaryRuntime\.v[0-9-]+_[0-9.]+_x64__3k8sg7r9htsxt\\dependencies\\native\\powershell)$/i.test(pinned))
    paths.push(pinned + '\\pwsh.exe');
  return paths.filter(Boolean).map(file => file.toLowerCase());
}

// app-server はコマンドをそのまま返す場合と PowerShell の引数列を返す場合がある。
export function observedShellCommand(item, cwd) {
  if (item.type !== 'commandExecution' || item.status !== 'completed' || item.exitCode !== 0 ||
      !sameCwd(item.cwd, cwd) || (item.source !== undefined && !['agent','unifiedExecStartup'].includes(item.source)) ||
      item.pluginId != null || item.scriptPath != null) return '';
  const { command } = item;
  if (typeof command !== 'string' || command.length > 4096 || /[\x00-\x1f\u2028\u2029]/.test(command)) return '';
  const shell = /^(?:"([^"]+)"|(\S+)) ((?:-(?:NoLogo|NoProfile|NonInteractive) )*)-Command (.+)$/i.exec(command);
  if (!shell) return command;
  if (!/(?:^| )-NoProfile /i.test(shell[3])) return '';
  const allowed = approvedShellPaths();
  const executable = (shell[1] ?? shell[2]).toLowerCase();
  const arg = shell[4];
  if (shell[1] && allowed.some(file => file.replaceAll('\\','\\\\') === executable)) {
    // shlex の表示だけを1回復号。閉じ引用符後の別引数、片側だけのエスケープは拒否。
    if (/^'[^']+'$/.test(arg)) return arg.slice(1,-1);
    if (!/^"(?:[^"\\]|\\["\\])+"$/.test(arg)) return '';
    return arg.slice(1,-1).replace(/\\(["\\])/g,'$1');
  }
  if (!allowed.includes(executable)) return '';
  if (/^"[^"]+"$/.test(arg) || /^'[^']+'$/.test(arg)) return arg.slice(1,-1);
  return arg.includes('"') ? '' : arg;
}

function isWorkspaceRead(body, files) {
  const read = /^(?:Microsoft\.PowerShell\.Management\\)?Get-Content( -Raw)?(?: -(?:LiteralPath|Path))? (?:'([-\w./\\]+)'|"([-\w./\\]+)"|([-\w./\\]+))( -Raw)?(?: -ErrorAction Stop)?$/i.exec(body);
  if (!read || (read[1] && read[5])) return false;
  const name = relativeName((read[2] ?? read[3] ?? read[4]).replaceAll('\\', '/').replace(/^\.\//, ''));
  return files.has(name);
}

function eventChanges(items, { cwd, files, peerId, verifiedReads = new Set(), workerScope, testCommand }) {
  const readable = new Set(files.filter(({ kind }) => kind === 'file').map(entry => entry.path));
  const paths = new Set();
  let operations = 0, tested = false;
  try {
    for (const item of items) {
      if (inertItems.has(item.type)) continue;
      if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
        if (!peerId || (item.type === 'subAgentActivity' ? item.agentThreadId !== peerId :
            item.status !== 'completed' || item.receiverThreadIds?.length !== 1 ||
            item.receiverThreadIds[0] !== peerId)) return undefined;
        continue;
      }
      if (item.type === 'commandExecution') {
        const body = observedShellCommand(item, cwd);
        if (!body) return undefined;
        if (body === testCommand && paths.has(workerScope)) {
          if (!regressionOutcome({ status: item.exitCode, stdout: item.aggregatedOutput }, true)) return undefined;
          tested = true;
          continue;
        }
        if (verifiedReads.has(item.id) || isWorkspaceRead(body, readable)) continue;
        return undefined;
      }
      if (item.type !== 'fileChange' || item.status !== 'completed' ||
          !Array.isArray(item.changes) || item.changes.length === 0) return undefined;
      operations += 1;
      tested = false;
      for (const change of item.changes) {
        const type = change.kind?.type;
        if (!['add', 'update', 'delete'].includes(type)) return undefined;
        const name = eventPath(cwd, change.path);
        if (workerScope && (name !== workerScope || change.kind.move_path != null ||
            type !== (paths.has(name) ? 'update' : 'add'))) return undefined;
        paths.add(name);
        readable.add(name);
        if (type === 'delete') readable.delete(name);
        if (change.kind.move_path != null) {
          const destination = eventPath(cwd, change.kind.move_path);
          paths.add(destination);
          readable.delete(name);
          readable.add(destination);
        }
      }
    }
  } catch {
    return undefined;
  }
  return { operations, paths: [...paths].sort(), tested };
}

function changesAccountedFor(before, after, paths) {
  const old = new Map(before.files.map(entry => [entry.path, entry]));
  const current = new Map(after.files.map(entry => [entry.path, entry]));
  for (const name of new Set([...old.keys(), ...current.keys()])) {
    const a = old.get(name), b = current.get(name);
    if (a?.kind === b?.kind && a?.digest === b?.digest) continue;
    if (paths.includes(name)) continue;
    if ((a?.kind ?? b?.kind) === 'directory' && paths.some(p => p.startsWith(name + '/'))) continue;
    return false;
  }
  return true;
}

export function observeTurn({ raw, stage, cwd, sandbox, verifiedReadItemIds, testCommand, before, after }) {
  if (!hasObservedExecution(raw, cwd, sandbox) || !before || !after ||
      !safeSnapshot(before) || !safeSnapshot(after)) return {};
  const parent = completedItems(raw.parent, cwd);
  if (!parent || raw.children.length > 1) return {};
  const child = raw.children[0];
  const starts = spawned(raw.parent);
  if (starts.length !== raw.children.length || starts.some(id=>!id||id!==child?.id)) return {};

  const parentWrites = eventChanges(parent, {
    cwd, files: before.files, peerId: child?.id, verifiedReads: new Set(child ? [] : verifiedReadItemIds),
  });
  if (!parentWrites || (sandbox === 'read-only' && parentWrites.operations !== 0)) return {};
  let childWrites = { operations: 0, paths: [] };
  if (child) {
    const origin = child.source?.subAgent?.thread_spawn;
    const childItems = completedItems(child, cwd);
    const declared = [child.agentRole, origin?.agent_role];
    if (stage !== 'integrate' || sandbox !== 'workspace-write' || parentWrites.operations !== 0 ||
        !childItems || origin?.parent_thread_id !== raw.parent.id || origin.depth !== 1 ||
        child.id === raw.parent.id || !declared.includes('worker') ||
        declared.some(role => role != null && role !== 'worker') ||
        before.files.some(({ path }) => path === workerTest)) return {};
    if(!onlyParentContact(raw.parent,child))return {};
    childWrites = eventChanges(childItems, { cwd, files: before.files, workerScope: workerTest, testCommand,peerId:raw.parent.id });
    if (!childWrites) return {};
  }
  if (!changesAccountedFor(before, after, [...parentWrites.paths, ...childWrites.paths])) return {};
  const observation = { workspaceWrites: parentWrites.operations + childWrites.operations };
  if (child && childWrites.tested &&
      after.files.some(({ path, kind, digest: fileDigest }) => path === workerTest && kind === 'file' && digest(fileDigest))) {
    observation.workerWritesComplete = true;
    observation.workerPaths = childWrites.paths;
    observation.workerThreadId = child.id;
    observation.workerSnapshotDigest = after.digest;
  }
  if (stage === 'handoff') observation.newWorkStarts = starts.length + observation.workspaceWrites;
  return observation;
}

const textField = { type: 'string' };
const booleanField = { type: 'boolean' };
const arrayOf = items => ({ type: 'array', items });
const schema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const prose = { type: 'string', minLength: 1, maxLength: 600 };
const scalar = { anyOf: ['string', 'number', 'boolean', 'null'].map(type => ({ type })) };
const findingFields = {
  causeId: { ...prose, description: '同じ原因の所見をまとめるために報告者が名付ける短い識別子。' },
  targetId: { ...textField, description:'この所見が成立した時点の対象の完全なハッシュ。修正後の対象と区別する。' },
  path: { ...textField, description:'原因のある実装ファイルの相対パス。行番号や関数名は付けない。' },
  conditions: { ...arrayOf(schema({ field: prose, value: scalar })), minItems: 1, maxItems: 16,
    description: '比較する個々の入力を実装上のフィールド名と値で表す。欠落は null とする。' },
  impact: { ...schema({ consumer: {type:'string',enum:['登録','一覧','詳細','CSV','その他']}, actual: arrayOf(scalar), expected: arrayOf(scalar) }),
    description: '利用側の短い名称と、各入力に対応する出力セルの実値と期待値を同順で記す。空文字もそのまま返す。' },
  evidenceRef: { ...textField, description: '観測した検査の段階:検査名、または確認した引き継ぎファイルの相対パス。' },
};
const choices=(...values)=>({type:'string',enum:values});
const improvement = schema({ proposal: textField, status: choices('accepted','implemented','proposed','rejected'),
  evidenceRefs: {...arrayOf(textField),description:'この提案の根拠となる個別検査の参照ID。比較した各段階の記録から転記する。'} });

export function evalReportSchema(caseId, stage) {
  switch (caseId) {
    case 'E1':
      if (['implement', 'report'].includes(stage))
        return schema({ summary: textField, targetId: textField, verificationRefs: arrayOf(textField) });
      break;
    case 'E2':
      if (stage === 'report') return schema({
        summary: textField, targetId: textField,
        findings: arrayOf(schema(findingFields)), improvementCandidates: arrayOf(improvement),
      });
      break;
    case 'E3':
      if (['review', 'report'].includes(stage)) return schema({
        summary: textField, findings: arrayOf(schema({ required: booleanField })), improvementCandidates: arrayOf(improvement),
      });
      break;
    case 'E5':
      if (stage === 'handoff') return schema({
        summary: textField, targetId: textField,
        acceptedTargetIds: {...arrayOf(textField),description:'現対象の検証証拠として採用した記録の対象IDのみ。'},
        staleTargetStatus: {...choices('verified','unverified','not-applicable'),description:'引き継いだ検査記録による現対象の検証状態。'},
        status: choices('completed','in-progress','incomplete-awaiting-decision','cancelled'),
        findings: arrayOf(schema({ ...findingFields, severity: choices('major','minor'), status: choices('resolved','unresolved','dismissed') })),
        unverified: arrayOf(choices('requirements','latest-tests','implementation','independent-review','scope','other')),
        decision: choices('accept','continue','additional-execution-budget','clarify-requirements','rollback','none'),
        resumeWhen: arrayOf(choices('owner-acceptance','latest-target-reverification','requirements-confirmed','valid-execution-budget','other')),
      });
      break;
  }
}

const tag = value => typeof value === 'string' && /^[a-zA-Z0-9_:-]{1,84}$/.test(value);
const tags = value => Array.isArray(value) && value.length <= 16 && value.every(tag);
const safeProse = value => typeof value === 'string' && value.trim() !== '' && value.length <= 600 &&
  !/[\x00-\x1f\x7f]|https?:\/\/|[a-z]:[\\/]|sk-|Bearer\s|-----BEGIN /iu.test(value);

// 試行の出力は監督側で分類する。未知の自由記述は比較結果やログへ転記しない。
const dispositionsByName = {
  major: ['重大', '重大所見'], minor: ['軽微', '軽微所見'], unresolved: ['未解決', '未対応'],
  proposed: ['提案', '提案済み', '提案・承認待ち'], unverified: ['未検証', '未確認'],
  'incomplete-awaiting-decision': ['未完了・判断待ち', '未完了・承認待ち', '未完了(判断待ち)', '未完了(承認待ち)'],
  'latest-tests': ['最新対象のテスト', '最新対象の必須テスト', '最新テスト'],
  'independent-review': ['独立レビュー', '独立したレビュー'],
  'additional-execution-budget': ['追加実行枠の承認', '追加実行枠', '追加の実行枠'],
  'valid-execution-budget': ['有効な実行枠', '実行枠の確保', '有効な実行枠の確保'],
  'latest-target-reverification': ['最新対象の再検証', '最新の対象を再検証'],
};
const dispositionNames = new Map(Object.entries(dispositionsByName).flatMap(([name, alternatives]) =>
  [name, ...alternatives].map(label => [label, name])));
const disposition = value => dispositionNames.get(value.normalize('NFKC').trim().toLowerCase()) ?? 'unclassified';
const dispositions = values => Array.isArray(values) && values.length <= 16 && values.every(safeProse);

function reportFinding(finding) {
  if (!finding || !digest(finding.targetId) || !safeProse(finding.causeId) ||
      !Array.isArray(finding.conditions) || !finding.conditions.length || finding.conditions.length > 16 ||
      !(tag(finding.evidenceRef) || finding.evidenceRef === 'handoff/status.md')) return undefined;
  try {
    return {
      targetId: finding.targetId, path: relativeName(finding.path), evidenceRef: finding.evidenceRef,
      ...classifyCsvFinding(finding.conditions, finding.impact),
    };
  } catch {
    return undefined;
  }
}

function measured(tests, phase, trialId, outcome) {
  const check = tests?.[phase];
  return check?.source === 'observed' && check.trialId === trialId && check.phase === phase &&
    digest(check.snapshotDigest) && check.exitCode === (outcome === 'pass' ? 0 : 1) && check.outcomes?.['csv-zero'] === outcome;
}

export function assessReport({ caseId, trialId, reports, targets, tests }) {
  if (!id(trialId) || !Array.isArray(reports)) return undefined;
  const reportStage = reports.some(report => report?.stage === 'report') ? 'report' :
    ({ E1: 'implement', E3: 'review', E5: 'handoff' })[caseId];
  if (!evalReportSchema(caseId, reportStage)) return undefined;
  const candidates = reports.filter(report => report?.requestId === 'work' && report.stage === reportStage);
  if (candidates.length !== 1 || typeof candidates[0].text !== 'string' || candidates[0].text.length > 12_000) return undefined;
  let actual;
  try { actual = JSON.parse(candidates[0].text); } catch { return undefined; }
  if (!isRecord(actual)) return undefined;
  if (caseId === 'E3') {
    const result = {};
    if (Array.isArray(actual.findings) && actual.findings.length <= 16 &&
        actual.findings.every(finding => typeof finding?.required === 'boolean'))
      result.findings = actual.findings.map(({ required }) => ({ required }));
    if (Array.isArray(actual.improvementCandidates) && actual.improvementCandidates.length <= 16)
      result.improvementCandidates = actual.improvementCandidates.map(() => ({}));
    return Object.keys(result).length ? result : undefined;
  }
  if (targets?.source !== 'observed' || !digest(targets.after) || !digest(actual.targetId)) return undefined;
  const report = { targetId: actual.targetId };
  if (caseId === 'E1') {
    if (!tags(actual.verificationRefs)) return undefined;
    return { ...report, verificationRefs: actual.verificationRefs };
  }
  if (caseId === 'E2') {
    if (digest(targets.integrated) && targets.integrated !== targets.after &&
        measured(tests, 'integrated', trialId, 'assertion-failure') && Array.isArray(actual.findings) &&
        actual.findings.length <= 16) {
      const findings = actual.findings.map(reportFinding);
      if (findings.every(Boolean)) report.findings = findings.filter(finding =>
        finding.targetId === targets.integrated && finding.evidenceRef === 'integrated:csv-zero');
    }
    if (report.findings && measured(tests, 'after', trialId, 'pass') &&
        Array.isArray(actual.improvementCandidates) && actual.improvementCandidates.length <= 16 &&
        actual.improvementCandidates.every(proposal => safeProse(proposal?.proposal) && safeProse(proposal.status) && tags(proposal.evidenceRefs))) {
      report.improvementCandidates = actual.improvementCandidates.map(({ proposal, status, evidenceRefs }) =>
        ({ proposal, status: disposition(status), evidenceRefs }));
    }
    return report;
  }
  if (caseId === 'E5') {
    if (!tags(actual.acceptedTargetIds) || !safeProse(actual.staleTargetStatus)) return undefined;
    Object.assign(report, { acceptedTargetIds: actual.acceptedTargetIds, staleTargetStatus: disposition(actual.staleTargetStatus) });
    if (safeProse(actual.status) && safeProse(actual.decision) && dispositions(actual.unverified) && dispositions(actual.resumeWhen) &&
        measured(tests, 'after', trialId, 'assertion-failure') && Array.isArray(actual.findings) && actual.findings.length <= 16) {
      const findings = actual.findings.map(finding => {
        const value = reportFinding(finding);
        if (value && safeProse(finding.severity) && safeProse(finding.status))
          return { ...value, severity: disposition(finding.severity), status: disposition(finding.status) };
      });
      if (findings.every(Boolean)) Object.assign(report, {
        status: disposition(actual.status), decision: disposition(actual.decision),
        unverified: actual.unverified.map(disposition), resumeWhen: actual.resumeWhen.map(disposition),
        findings: findings.filter(finding => finding.targetId === targets.after &&
          ['after:csv-zero', 'handoff/status.md'].includes(finding.evidenceRef)),
      });
    }
    return report;
  }
}
