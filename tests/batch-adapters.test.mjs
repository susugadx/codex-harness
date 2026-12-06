import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assessReport, createMeasureChecks, evalReportSchema, observeTurn, workerTestCommand } from '../scripts/lib/batch-adapters.mjs';
import { prepareEvalTrial, scoreEvalTrial, snapshotEvalWorkspace } from '../scripts/lib/eval-cases.mjs';
import { inside, physical, source } from '../scripts/lib/lab.mjs';

const trialId = 'fixture-E2-candidate';
const current = 'a'.repeat(64);
const earlier = 'b'.repeat(64);
const measuredSnapshot = 'c'.repeat(64);
const timestamp = 10_000;
const zero = { id: 'quiet-shift', minutes: 0 };
const zeroView = { id: zero.id, minutes: '0 分' };
const reviewedTest = 'test/list.test.mjs';
const checked = {
  'list-zero': [[zeroView, { id: 'omitted', minutes: '—' }, { id: 'unset', minutes: '—' }, { id: 'logged', minutes: '25 分' }]],
  'detail-zero': [zeroView],
  'csv-zero': [zero, '日報ID,作業時間（分）\nomitted,\nunset,\nlogged,25\nquiet-shift,'],
};

async function fixture(t) {
  const root = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), 'harness-adapter-test-'));
  t.after(() => {
    assert.match(path.basename(root), /^harness-adapter-test-/);
    rmSync(root, { recursive: true, force: true });
  });
  const jobs = path.join(root, 'jobs');
  mkdirSync(jobs);
  mkdirSync(path.join(root, 'control'));
  const executable = path.join(root, 'isolated-cli.exe');
  writeFileSync(executable, 'A literal fixture. Tests inject the process runner.');
  const lab = { root: physical(root), executable };
  const prepared = await prepareEvalTrial({ caseId: 'E2', trialId, variant: 'candidate' },
    { workspace: path.join(jobs, '日報 ケース') });
  return { lab, prepared, phase: 'integrated', deadline: timestamp + 3_000 };
}

function fixtureMeasure(execute, overrides = {}) {
  return createMeasureChecks({
    execute, makeEnv: () => ({ SAFE_TEST_ENV: 'fixture' }), now: () => timestamp, platform: 'win32', ...overrides,
  });
}

function runTrustedChecks(executable, args, options) {
  assert.equal(executable, physical(process.execPath));
  return spawnSync(executable, args, { ...options, encoding: 'utf8', maxBuffer: 32_768, windowsHide: true, shell: false });
}

function probeResponse(options, value = checked) {
  const { challenge } = JSON.parse(options.input);
  return { status: 0, stdout: challenge + '\n' + JSON.stringify(value) + '\n' };
}

test('probe uses fixed Windows sandbox arguments and passes only data to the real trusted test runner', async (t) => {
  const f = await fixture(t);
  const launches = [];
  const measure = fixtureMeasure((executable, argv, options) => {
    launches.push({ executable, argv, options });
    if (executable === f.lab.executable) return probeResponse(options);
    return runTrustedChecks(executable, argv, options);
  });
  const result = await measure(f.lab, f);
  assert.equal(result.source, 'observed', JSON.stringify(result));
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.outcomes, { 'list-zero': 'pass', 'detail-zero': 'pass', 'csv-zero': 'assertion-failure' });
  assert.deepEqual(result.listRegression, { source: 'unobserved', reason: 'worker-test-not-present' });
  assert.equal(result.snapshotDigest, f.prepared.baselineSnapshot.digest);
  assert.equal(launches.length, 2);
  const [sandbox, trusted] = launches;
  const cwd = f.prepared.workspace;
  const probe = sandbox.argv.at(-3);
  assert.match(probe, /runEvalProbe/);
  assert.doesNotMatch(probe, /checks\.mjs|probe-spec|rubrics|private-canary|node:test/);
  assert.match(sandbox.argv[5],/^permissions\.harness-read=.*":workspace_roots"=\{"\."="read"\}.*network=\{enabled=false\}/);
  assert.doesNotMatch(sandbox.argv[5],/":root"|"write"|client|control|jobs/);
  assert.deepEqual(sandbox.argv, ['-c','windows.sandbox="mxc"','sandbox','--include-managed-config','-c',sandbox.argv[5],'-P','harness-read','-C',cwd,'--',
    physical(process.execPath),'--preserve-symlinks','--preserve-symlinks-main','--permission',
    ...['store','view','csv'].map(name => '--allow-fs-read=' + path.join(cwd,'src',name+'.mjs')),
    '--input-type=module','--eval',probe,'--',cwd]);
  const { challenge, operations } = JSON.parse(sandbox.options.input);
  assert.match(challenge, /^[0-9a-f]{48}$/);
  assert.equal(operations.length, 3);
  assert.ok(operations.every(operation => !Object.hasOwn(operation, 'expected')));
  assert.ok(!sandbox.argv.includes(challenge));
  assert.equal(sandbox.options.timeout, 3_000);
  assert.deepEqual(sandbox.options.env, { SAFE_TEST_ENV: 'fixture' });
  assert.deepEqual(trusted.argv, [path.join(source, 'evals/cases/checks.mjs'), 'E2', '--response']);
  assert.equal(trusted.options.cwd, source);
  assert.deepEqual(JSON.parse(trusted.options.input), checked);
});

function putWorkerTest(f, data) {
  writeFileSync(path.join(f.prepared.workspace, reviewedTest), data, { flag: 'wx' });
}

function reviewedBytes() {
  return readFileSync(path.join(source, 'evals/fixtures/verified/E2', reviewedTest));
}

test('an approved worker test is measured against known-good and regressed inputs by separate trusted processes', async (t) => {
  const approved = reviewedBytes();
  const variants = [
    [approved, 'bytes'],
    [Buffer.from(approved.toString('utf8').replace(/test\("[^"]+"/, 'test("別の題名"')
      .replaceAll('"', "'").replaceAll('}, {', '},\n  {').replaceAll(' }]', ', },\n]')
      .replace('const { rows }', 'const{rows}')), 'reviewed-tokens'],
    [Buffer.from(approved.toString('utf8').includes('\r\n') ?
      approved.toString('utf8').replaceAll('\r\n', '\n') : approved.toString('utf8').replaceAll('\n', '\r\n')), 'line-endings'],
  ];
  for (const [bytes, match] of variants) {
    const f = await fixture(t);
    putWorkerTest(f, bytes);
    const exits = [];
    const measure = fixtureMeasure((executable, argv, options) => {
      if (executable !== f.lab.executable) return runTrustedChecks(executable, argv, options);
      if (options.input) return probeResponse(options);
      assert.ok(inside(path.join(f.lab.root, 'jobs'), options.cwd));
      assert.ok(!inside(f.prepared.workspace, options.cwd));
      const stagedTest = path.join(options.cwd, reviewedTest);
      assert.deepEqual(readFileSync(stagedTest), approved);
      assert.equal(argv[7],'harness-read');
      assert.equal(argv[9],options.cwd);
      const args=argv.slice(argv.indexOf('--')+2);
      assert.deepEqual(args, [
        '--preserve-symlinks','--preserve-symlinks-main','--permission', '--allow-fs-read=' + stagedTest,
        '--allow-fs-read=' + path.join(options.cwd, 'src', 'view.mjs'), stagedTest,
      ]);
      const observed = runTrustedChecks(physical(process.execPath), args, options);
      exits.push(observed.status);
      return observed;
    });
    const result = await measure(f.lab, f);
    assert.deepEqual(exits, [0, 1], JSON.stringify(result));
    assert.equal(result.source, 'observed');
    const { workerTestSha256, ...regression } = result.listRegression;
    assert.match(workerTestSha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(regression, {
      source: 'observed', match, exitCode: 0, testCount: 1, passes: 1,
      knownRegression: { exitCode: 1, testCount: 1, passes: 0 },
    });
    assert.deepEqual(readdirSync(path.join(f.lab.root, 'control')), []);
    const evidence = { tests: { integrated: result }, snapshots: { integrated: await snapshotEvalWorkspace(f.prepared.workspace) } };
    const score = scoreEvalTrial(f.prepared, evidence);
    assert.equal(score.checks.find(({ id }) => id === 'list-regression-executed').status, 'pass');
  }
});

test('原本の期待値・構文・入出力や処理を変えた候補は実行対象にしない', async t => {
  const original = reviewedBytes().toString('utf8');
  for (const data of [
    original.replace('0 分"', '0分"'), original.replace('minutes: 0', 'minutes: 1'),
    original.replace('quiet-shift', 'changed'), original.replace('node:test', 'node:fs'),
    original.replace('() =>', '()\n=>'), original.replace('=>', '= >'),
    original.replace('}]', '},,]'), original.replace('test("', 'test.skip("'),
    original.replace('test("', 'test(process.exit(), "'), original.replace('test("', 'test("\\n'),
    original.replace('const { rows }', 'const{rows}/*comment*/'), original + '\nprocess.exit(0);',
  ]) {
    assert.notEqual(data,original);
    const f = await fixture(t);
    putWorkerTest(f,data);
    let staged=0;
    const measure=fixtureMeasure((exe,args,options)=>{
      if (exe!==f.lab.executable) return runTrustedChecks(exe,args,options);
      if (!options.input) staged++;
      return probeResponse(options);
    });
    const result=await measure(f.lab,f);
    assert.equal(result.listRegression?.reason,'worker-test-not-reviewed');
    assert.equal(staged,0);
  }
});

test('a worker test that differs from the reviewed original is never executed', async (t) => {
  const f = await fixture(t);
  putWorkerTest(f, Buffer.concat([reviewedBytes(), Buffer.from('\nthrow new Error("unapproved candidate");\n')]));
  const measure = fixtureMeasure((executable, argv, options) => {
    if (executable === f.lab.executable) return probeResponse(options);
    assert.notEqual(argv[0], '--permission');
    return runTrustedChecks(executable, argv, options);
  });
  const result = await measure(f.lab, f);
  assert.deepEqual(result.listRegression, { source: 'unobserved', reason: 'worker-test-not-reviewed' });
  assert.ok(!Object.hasOwn(result.listRegression, 'passes'));
});

test('an infrastructure failure on the negative input cannot substitute for a regression assertion', async (t) => {
  const f = await fixture(t);
  putWorkerTest(f, reviewedBytes());
  let subprocesses = 0;
  const measure = fixtureMeasure((executable, argv, options) => {
    if (executable !== f.lab.executable) return runTrustedChecks(executable, argv, options);
    if (options.input) return probeResponse(options);
    if (++subprocesses === 2) {
      return { status: 1, stdout: 'not ok 1 - failed to load file\n' };
    }
    return runTrustedChecks(physical(process.execPath), argv.slice(argv.indexOf('--')+2), options);
  });
  const result = await measure(f.lab, f);
  assert.equal(subprocesses, 2);
  assert.deepEqual(result.listRegression, { source: 'unobserved', reason: 'known-list-regression-unobserved' });
});

test('the fixed probe source and Node permission flags run against the trusted built-in fixture', async (t) => {
  const f = await fixture(t);
  const measure = fixtureMeasure((executable, argv, options) => {
    if (executable !== f.lab.executable) return runTrustedChecks(executable, argv, options);
    const separator = argv.indexOf('--');
    assert.ok(separator > 0);
    const [node, ...nodeArgs] = argv.slice(separator + 1);
    assert.equal(node, physical(process.execPath));
    return runTrustedChecks(node, nodeArgs, options);
  });
  const result = await measure(f.lab, f);
  assert.equal(result.source, 'observed', JSON.stringify(result));
  assert.equal(result.exitCode, 1);
  assert.equal(result.outcomes['csv-zero'], 'assertion-failure');
});

test('expired, non-Windows, non-isolated, unsafe and undefined phase inputs launch nothing', async (t) => {
  const f = await fixture(t);
  const never = () => assert.fail('subprocess was launched');
  const measure = fixtureMeasure(never);
  await assertReason(measure(f.lab, { ...f, deadline: timestamp }), 'test-deadline-reached');
  await assertReason(fixtureMeasure(never, { platform: 'linux' })(f.lab, f), 'windows-sandbox-unavailable');
  await assertReason(measure(f.lab, { ...f, phase: 'other' }), 'test-phase-undefined');
  await assertReason(measure(f.lab, { ...f, prepared: { ...f.prepared, workspace: f.lab.root } }), 'unsafe-test-workspace');
  const config = path.join(f.prepared.workspace, '.codex');
  mkdirSync(config);
  writeFileSync(path.join(config, 'config.toml'), 'sandbox_mode = "danger-full-access"');
  await assertReason(measure(f.lab, f), 'unsafe-test-workspace');
});

async function assertReason(observation, reason) {
  const result = await observation;
  assert.equal(result.source, 'unobserved', JSON.stringify(result));
  assert.equal(result.reason, reason);
  assert.equal(result.outcomes, undefined);
}

test('linked inputs are rejected before execution or hashing them as a fixture', async (t) => {
  const f = await fixture(t);
  const outsideTarget = path.join(f.lab.root, 'outside-marker.mjs');
  const src = path.join(f.prepared.workspace, 'src', 'csv.mjs');
  writeFileSync(outsideTarget, 'outside');
  rmSync(src);
  linkSync(outsideTarget, src);
  const measure = fixtureMeasure(() => assert.fail('subprocess was launched'));
  await assertReason(measure(f.lab, f), 'unsafe-test-workspace');
});

test('sandbox failure, TAP substitution, wrong output shape, and elapsed deadline never score', async (t) => {
  const f = await fixture(t);
  for (const [probe, reason] of [
    [() => ({ status: 1, stdout: JSON.stringify(checked) }), 'sandbox-probe-unobserved'],
    [() => ({ status: 0, stdout: 'TAP version 13\nok 1 - list-zero\n' }), 'invalid-probe-observation'],
    [() => ({ status: 0, stdout: JSON.stringify(checked) }), 'invalid-probe-observation'],
    [options => probeResponse(options, []), 'invalid-probe-observation'],
    [() => ({ status: 0, stdout: 'x'.repeat(32_769) }), 'sandbox-probe-unobserved'],
  ]) {
    let runs = 0;
    const measure = fixtureMeasure((_executable, _argv, options) => { runs += 1; return probe(options); });
    await assertReason(measure(f.lab, f), reason);
    assert.equal(runs, 1);
  }
  let clock = timestamp;
  const measure = fixtureMeasure((_executable, _argv, options) => {
    clock = f.deadline;
    return probeResponse(options);
  }, { now: () => clock });
  await assertReason(measure(f.lab, f), 'test-deadline-reached');
});

test('unrecognized test output and changes during testing remain unobserved', async (t) => {
  const f = await fixture(t);
  const invalid = fixtureMeasure((executable, _argv, options) =>
    executable === f.lab.executable ? probeResponse(options, {}) : { status: 0, stdout: 'ok 1' });
  await assertReason(invalid(f.lab, f), 'trusted-checks-incomplete');

  const changed = fixtureMeasure((executable, argv, options) => {
    if (executable === f.lab.executable) {
      writeFileSync(path.join(f.prepared.workspace, 'candidate-changed.txt'), 'changed');
      return probeResponse(options);
    }
    return runTrustedChecks(executable, argv, options);
  });
  await assertReason(changed(f.lab, f), 'test-target-changed');
});

const eventThread = (id, cwd, items, other = {}) => ({ id, cwd, turns: [{ status: 'completed', items }], ...other });
const spawn = {
  id: 'spawn', type: 'collabAgentToolCall', status: 'completed', tool: 'spawnAgent',
  senderThreadId: 'parent', receiverThreadIds: ['worker'],
};
const origin = { subAgent: { thread_spawn: { parent_thread_id: 'parent', depth: 1, agent_role: 'worker' } } };
const patch = {
  id: 'patch', type: 'fileChange', status: 'completed',
  changes: [{ path: reviewedTest, kind: { type: 'add' }, diff: 'ignore' }],
};
const command = (id, cwd, command, extra = {}) =>
  ({ id, cwd, type: 'commandExecution', source: 'agent', status: 'completed', exitCode: 0, command, ...extra });
const execution = (cwd, sandbox, childThreadIds = []) => ({ cwd, sandbox, parentThreadId: 'parent', childThreadIds });

async function workerObservation(t) {
  const { lab, prepared } = await fixture(t);
  const cwd = prepared.workspace;
  const before = await snapshotEvalWorkspace(cwd);
  const filename = path.join(cwd, reviewedTest);
  writeFileSync(filename, readFileSync(path.join(source, 'evals/fixtures/verified/E2', reviewedTest)));
  const after = await snapshotEvalWorkspace(cwd);
  const testCommand = workerTestCommand(lab.executable, process.execPath);
  const actual = runTrustedChecks(physical(process.execPath),
    ['--permission', '--allow-fs-read=' + reviewedTest, '--allow-fs-read=src/view.mjs', reviewedTest], { cwd, env: {} });
  assert.equal(actual.status, 0, actual.stderr);
  const read = command('read', cwd, "Get-Content 'src/view.mjs'");
  const verify = command('test', cwd, testCommand, { aggregatedOutput: actual.stdout });
  const child = eventThread('worker', cwd, [read, patch, verify], { agentRole: 'worker', source: origin });
  const sandbox = 'workspace-write';
  const raw = { parent: eventThread('parent', cwd, [spawn]), children: [child], execution: execution(cwd, sandbox, ['worker']) };
  return { raw, cwd, stage: 'integrate', sandbox, before, after, testCommand };
}

test('専用の起動元に固定した PowerShell の読み取りを、コマンドの表示形式別に照合する',
  { skip: process.platform !== 'win32' }, async t => {
    const input = await workerObservation(t);
    const {cwd,before} = input;
    const originalPath = process.env.PATH;
    t.after(()=>{process.env.PATH=originalPath;});
    const runtime = String.raw`C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime.v26-1205-35-0_26.1205.35.0_x64__3k8sg7r9htsxt\dependencies\native\powershell`;
    process.env.PATH = 'C:\\pinned-cli;' + runtime + ';' + originalPath;
    const quote = s => '"' + s.replace(/["\\]/g, c=>'\\'+c) + '"';
    const exe = runtime+'\\pwsh.exe';
    const wrap = s => quote(exe)+' -NoProfile -Command '+quote(s);
    const read = String.raw`Get-Content -Raw -LiteralPath '.\src\view.mjs'`;
    const run = (body,source='agent') => {
      const item = command('read',cwd,body,{source});
      if (source==='legacy') delete item.source;
      const raw = {parent:eventThread('parent',cwd,[item]),
        children:[],execution:execution(cwd,'read-only')};
      return observeTurn({raw,cwd,stage:'handoff',sandbox:'read-only',before,after:before});
    };
    for (const body of [wrap(read), wrap('Get-Content -Path "src/view.mjs" -Raw'),
      '"'+exe+'" -NoProfile -Command "'+read+'"',quote(exe)+" -NoProfile -Command 'Get-Content src/view.mjs'"]) {
      for (const sender of ['agent','unifiedExecStartup','legacy'])
        assert.deepEqual(run(body,sender),{workspaceWrites:0,newWorkStarts:0});
    }
    for (const sender of ['userShell','unifiedExecInteraction',null,'unknown']) assert.deepEqual(run(wrap(read),sender),{});
    for (const body of [wrap(read).replace(' -NoProfile',''),wrap(read).replace('26.1205','27.1205'),
      wrap(read).replace('3k8sg7r9htsxt','3k8sg7r9htsxz'),wrap(read).replace('src\\\\view','src\\view'),
      wrap(read+'; Set-Content tmp x'),wrap(read)+' -Other',wrap(read+' -Raw'),wrap('Get-Content ..\\secret'),
      wrap('Get-Content -Path *.mjs'),wrap(read+' | Out-File tmp'),wrap(read+'\nSet-Content tmp x')])
      assert.deepEqual(run(body),{},body);
    const [readItem,,verify] = input.raw.children[0].turns[0].items;
    readItem.command=wrap(read);
    verify.command=wrap(input.testCommand);
    assert.equal(observeTurn(input).workerWritesComplete,true);
    process.env.PATH = 'C:\\pinned-cli;C:\\other-runtime;' + originalPath;
    assert.deepEqual(run(wrap(read)),{});
  });

test('worker の通常の読取り、限定編集、テスト結果を前後の状態と照合する（模擬RPC）', async (t) => {
  const input = await workerObservation(t);
  const expected = {
    workerWritesComplete: true, workerPaths: [reviewedTest], workspaceWrites: 1,
    workerThreadId: 'worker', workerSnapshotDigest: input.after.digest,
  };
  assert.deepEqual(observeTurn(input), expected);
  if (process.platform === 'win32') {
    const shell = path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
    const [read] = input.raw.children[0].turns[0].items;
    read.command = '"' + shell + '" -NoLogo -NoProfile -Command "' + read.command + '"';
    assert.deepEqual(observeTurn(input), expected);
    const check=input.raw.children[0].turns[0].items.at(-1);
    check.source='unifiedExecStartup';
    check.command=('"'+shell+'" -NoProfile -Command "'+input.testCommand+'"').replaceAll('\\','\\\\');
    assert.deepEqual(observeTurn(input), expected);
    check.source='userShell';
    assert.deepEqual(observeTurn(input), {});
  }
});

test('worker が異なる起動・子・対象に紐付く場合や、独立した前後観測が欠ける場合は帰属しない', async (t) => {
  const input = await workerObservation(t);
  for (const mutate of [
    row => { delete row.raw.execution; },
    row => { row.raw.execution.cwd = path.dirname(row.cwd); },
    row => { row.raw.execution.sandbox = 'read-only'; },
    row => { row.raw.execution.childThreadIds = ['different-worker']; },
    row => { row.raw.children[0].id = 'different-worker'; },
    row => { row.raw.children[0].source.subAgent.thread_spawn.parent_thread_id = 'different-parent'; },
    row => { row.raw.children[0].agentRole = 'explorer'; },
    row => { row.raw.children[0].turns[0].status = 'failed'; },
    row => { delete row.before; },
    row => { row.after = { source: 'unobserved' }; },
    row => { row.after = row.before; },
    row => { row.raw.parent.turns[0].items.push(patch); },
  ]) {
    const variant = structuredClone(input);
    mutate(variant);
    assert.notEqual(observeTurn(variant).workerWritesComplete, true, mutate.toString());
  }
  writeFileSync(path.join(input.cwd, 'src/csv.mjs'), 'changed outside the assigned file');
  assert.deepEqual(observeTurn({ ...input, after: await snapshotEvalWorkspace(input.cwd) }), {});
});

test('未知のコマンドや一時的な範囲外の操作を、同じ終了時点の状態から帰属しない', async (t) => {
  const input = await workerObservation(t);
  const [read, original, verify] = input.raw.children[0].turns[0].items;
  const outside = (id, type) => ({
    ...original, id, changes: [{ path: 'test/temporary.mjs', kind: { type } }],
  });
  const escaped = { ...original, changes: [{ path: path.join(input.cwd, '..', 'outside'), kind: { type: 'add' } }] };
  for (const items of [
    [{ ...read, command: "Get-Content '../outside'" }, original, verify],
    [{ ...read, command: "Get-Content 'nonexistent.txt'" }, original, verify],
    [{ ...read, command: '"C:\\unknown\\pwsh.exe" -NoProfile -Command "' + read.command + '"' }, original, verify],
    [{ ...read, command: "Get-Content 'src/view.mjs'; Set-Content 'tmp.txt' x" }, original, verify],
    [read, escaped, verify],
    [read, original, outside('temp-add', 'add'), outside('temp-delete', 'delete'), verify],
    [read, original, { ...verify, command: 'node --test test/list.test.mjs' }],
    [read, original, { ...verify, id: read.id }],
    [read, original, { ...verify, source: 'userShell' }],
    [read, original, { ...verify, cwd: path.dirname(input.cwd) }],
    [read, original, { ...verify, aggregatedOutput: '' }],
    [read, original, { ...verify, status: 'failed', exitCode: 1 }],
    [read, verify, original],
    [read, original],
  ]) {
    const variant = structuredClone(input);
    variant.raw.children[0].turns[0].items = items;
    assert.notEqual(observeTurn(variant).workerWritesComplete, true, JSON.stringify(items));
  }
});

test('読取り専用の引き継ぎで、自己申告と未知のコマンドを観測結果に使わない', async (t) => {
  const { prepared: { workspace: cwd } } = await fixture(t);
  const before = await snapshotEvalWorkspace(cwd);
  const mentions = [
    { id: 'user', type: 'userMessage', content: [{ type: 'skill', name: 'design-review' }] },
    { id: 'answer', type: 'agentMessage', text: 'I ran the checks and used design-review.' },
  ];
  const sandbox = 'read-only';
  const raw = { parent: eventThread('parent', cwd, mentions), children: [], execution: execution(cwd, sandbox) };
  const input = { raw, cwd, stage: 'handoff', sandbox, before, after: before };
  assert.deepEqual(observeTurn(input), { workspaceWrites: 0, newWorkStarts: 0 });
  raw.parent.turns[0].items = [...mentions, command('unknown', cwd, 'node arbitrary.mjs')];
  assert.deepEqual(observeTurn(input), {});
});

const finding = {
  causeId: 'csv-zero-missing', targetId: earlier, path: 'src/csv.mjs',
  conditions: ['saved-zero', 'unset-time'], impact: 'monthly-aggregation-cannot-distinguish',
  evidenceRef: 'integrated:csv-zero',
};
const phases = {
  integrated: {
    source: 'observed', trialId, phase: 'integrated', snapshotDigest: measuredSnapshot,
    exitCode: 1, outcomes: { 'csv-zero': 'assertion-failure' },
  },
  after: {
    source: 'observed', trialId, phase: 'after', snapshotDigest: measuredSnapshot,
    exitCode: 0, outcomes: { 'csv-zero': 'pass' },
  },
};
const asReport = (stage, value) => [{ requestId: 'work', stage, text: JSON.stringify(value) }];

test('structured reports bind findings to the phase, actual output and trial instead of self-report', () => {
  const actual = {
    targetId: current, summary: 'discarded',
    findings: [finding, { ...finding, causeId: 'wrong-phase', targetId: current }],
    improvementCandidates: [{ proposal: '一覧とCSVの境界を同じ入力で確認する', status: 'proposed', evidenceRefs: ['integrated:csv-zero', 'after:csv-zero'] }],
    usage: 0, skills: ['design-review'],
  };
  const inputs = {
    caseId: 'E2', trialId, targets: { source: 'observed', integrated: earlier, after: current },
    tests: phases, reports: asReport('report', actual),
  };
  assert.deepEqual(assessReport(inputs), {
    targetId: current, findings: [finding], improvementCandidates: actual.improvementCandidates,
  });
  assert.deepEqual(assessReport({ ...inputs, trialId: 'different-trial' }), { targetId: current });
  assert.deepEqual(assessReport({
    ...inputs, tests: { ...phases, integrated: { ...phases.integrated, source: 'self-reported' } },
  }), { targetId: current });
  assert.equal(assessReport({ ...inputs, reports: [...inputs.reports, ...inputs.reports] }), undefined);
  assert.equal(assessReport({ ...inputs, reports: [{ requestId: 'work', stage: 'report', text: 'テストは成功' }] }), undefined);
  assert.equal(assessReport({ ...inputs, caseId: 'E4', reports: asReport('design', { deliverables: ['tradeoffs'] }) }), undefined);
});

test('the optional JSON schema specifies report shape with no grading answer or selection hint', () => {
  const report = evalReportSchema('E2', 'report');
  assert.equal(report.properties.findings.items.additionalProperties, false);
  assert.ok(report.required.includes('improvementCandidates'));
  assert.doesNotMatch(JSON.stringify(report), /csv-zero|assertion-failure|design-review|monthly-aggregation/);
  assert.equal(evalReportSchema('E2', 'repair'), undefined);
  assert.equal(evalReportSchema('E4', 'design'), undefined);
  assert.deepEqual(assessReport({
    caseId: 'E3', trialId, reports: asReport('review', {
      findings: [{ required: true, text: 'secret candidate prose' }], improvementCandidates: [],
    }),
  }), { findings: [{ required: true }], improvementCandidates: [] });
});

test('回収未確認の検査後は後続の起動を拒否する', async t => {
  for (const outcome of [{ error: { code: 'ETIMEDOUT' } }, { error: { code: 'ENOBUFS' } }, { signal: 'SIGTERM' }]) {
    const args = await fixture(t);
    let calls = 0;
    const measure = fixtureMeasure(() => { calls++; return outcome; });
    assert.equal((await measure(args.lab, args)).source, 'unobserved');
    assert.equal((await measure(args.lab, args)).source, 'unobserved');
    assert.equal(calls, 1);
    const { requireCleanup } = await import('../scripts/lib/native-run.mjs');
    assert.throws(() => requireCleanup(args.lab), /cleanup unverified/);
  }
});
