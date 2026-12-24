import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmdirSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  command, fixture, get, policy, put, qa, readState, rejected, reviewer, roleText, run,
  skill, snapshot, succeeded, windows,
} from './helpers/distribution.mts';

async function hold(script: string) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]);
  const closed = once(child, 'close');
  let output = '';
  child.stderr.on('data', (data: Buffer) => { output += data; });
  try {
    for await (const data of child.stdout) {
      assert.ok(Buffer.isBuffer(data));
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

test('rejects links on source and destination ancestors and the journal path', (t) => {
  const f = fixture(t);
  const outside = path.join(f.root, 'outside');
  put(outside, 'SKILL.md', 'outside sentinel');
  const outsideBefore = snapshot(outside);
  const linkedDestination = path.join(f.root, 'link');
  const linkDirectory = (from: string, to: string) => symlinkSync(from, to, windows ? 'junction' : 'dir');
  linkDirectory(outside, linkedDestination);
  rejected(run(f, ['-Mode', 'Apply'], { destination: linkedDestination }), 'Error', 'link-or-reparse-point');
  mkdirSync(path.join(f.destination, '.agents'), { recursive: true });
  linkDirectory(outside, path.join(f.destination, '.agents/skills'));
  const destinationConflict = run(f, ['-Mode', 'Apply']);
  rejected(destinationConflict, 'Conflict');
  assert.equal(destinationConflict.files?.find(({ path }) => path === skill)?.reason, 'link-or-reparse-point');
  assert.equal(existsSync(path.join(f.destination, qa)), false);

  const sourceDirectory = path.join(f.source, 'skills/example-skill');
  rmSync(path.join(sourceDirectory, 'SKILL.md'));
  rmdirSync(sourceDirectory);
  linkDirectory(outside, sourceDirectory);
  const sourceConflict = run(f, ['-Mode', 'Apply']);
  rejected(sourceConflict, 'Conflict');
  assert.equal(sourceConflict.files?.find(({ path }) => path === skill)?.reason, 'link-or-reparse-point');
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
    assert.equal(failed.failure?.path, reviewer);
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
async function interrupt(f: ReturnType<typeof fixture>, mode: 'Apply' | 'Restore', first: string) {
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
      assert.ok(Buffer.isBuffer(data));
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
  assert.ok(state.pending);
  assert.equal(state.pending.mode,'Restore');
  assert.ok('paths' in state.pending && Array.isArray(state.pending.paths)
    && state.pending.paths.every((item: unknown) => typeof item === 'string'));
  assert.ok(state.pending.paths.includes(policy));
  assert.ok(!existsSync(path.join(f.destination,policy)));
  const plan = run(f);
  rejected(plan,'PendingRecovery');
  assert.ok(typeof plan.planDigest === 'string');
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
  assert.equal(plan.files?.[0]?.reason,'path-is-not-a-regular-file');
});

test('a killed Apply leaves a journal, Plan stays read-only and explicit recovery reverses the partial transaction', { timeout: 90000 }, async (t) => {
  const f = fixture(t);
  const artifact = f.manifest.artifacts.find(({ kind }) => kind === 'skill');
  assert.ok(artifact);
  const first = '.agents/skills/example-skill/references/a-000.md';
  for (let index = 0; index < 150; index += 1) {
    const name = `references/a-${String(index).padStart(3, '0')}.md`;
    artifact.files.push(name);
    put(f.source, `skills/example-skill/${name}`, `fixture-${index}\n`);
  }
  f.save();
  await interrupt(f,'Apply',first.replace('000','001'));
  assert.ok(existsSync(path.join(f.destination, first)));
  assert.equal(readState(f.destination).pending?.mode, 'Apply');
  assert.equal(readState(f.destination).history.length, 0);
  put(f.destination, 'backups/harness-sync/stage.tmp', 'not part of the interrupted operation');
  const partial = snapshot(f.destination);
  const pending = run(f);
  rejected(pending, 'PendingRecovery');
  assert.ok(typeof pending.planDigest === 'string');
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
  assert.equal(conflict.files?.find(({ path }) => path === first)?.reason, 'destination-changed-during-interruption');
  assert.equal(get(f.destination, first), 'a post-interruption hand edit');
  assert.equal(readState(f.destination).pending?.mode, 'Apply');

  put(f.destination, first, 'fixture-0\n');
  const recovered = succeeded(run(f,recover));
  assert.equal(recovered.recovery, 'Recovered');
  assert.ok(!existsSync(path.join(f.destination, first)));
  const plan = succeeded(run(f));
  assert.ok(typeof plan.planDigest === 'string');
  const applied = succeeded(run(f, ['-Mode', 'Apply','-ExpectedPlanDigest',plan.planDigest]));
  assert.equal(get(f.destination, 'backups/harness-sync/stage.tmp'), 'not part of the interrupted operation');
  assert.equal(applied.writes, 154);
  const verified = succeeded(run(f, ['-Mode', 'Verify']));
  assert.equal(verified.files?.length, 154);
  assert.equal(readState(f.destination).history.length, 1);
  assert.equal(readState(f.destination).pending, null);
});
