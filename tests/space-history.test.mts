import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { phaseConditions, summarizePhase } from '../scripts/lib/space-history.mjs';
import { GiB, setup } from './helpers/space.mts';

const conditions = { phase: 'rust', environment: 'windows-x64', parallelism: 2,
  cache: 'cold', build: 'release', dependencies: 'lock1' };
const startMemory = { availableBytes: 8 * GiB, committedBytes: 10 * GiB, commitLimitBytes: 16 * GiB,
  pageFileBytes: 4 * GiB, pageFileUsedBytes: 2 * GiB };
const measured = { samples: 3, missing: 0, maxGapMs: 1100,
  minAvailableBytes: 5 * GiB, peakCommittedBytes: 14 * GiB, minCommitHeadroomBytes: GiB };
const empty = { samples: 0, missing: 0, maxGapMs: 10,
  minAvailableBytes: null, peakCommittedBytes: null, minCommitHeadroomBytes: null };
const generation = 'a'.repeat(64);
const run = { generation, conditions, outcome: 'success', interference: 'clear', measurement: { generation, ...measured } };
const before = { allowed: true, memory: { sample: startMemory, plannedBytes: 3 * GiB } };
const after = { memory: { sample: startMemory, plannedBytes: 0 } };
const row = { generation, memoryBytes: 3 * GiB, active: false, before, after };

test('status の実行直前と終了を使い、途中の急増と回復を残す。ページファイルの増加は加算しない', t => {
  const { job, options, volume } = setup(t);
  let memory = { ...startMemory, availableBytes: 11 * GiB };
  options.measure = () => ({ volume, freeBytes: 60 * GiB, memory });
  const task = job('Build');
  const { generation } = task.started(GiB, { memoryBytes: 3 * GiB });
  memory = startMemory;
  assert.equal(task.measure('before', { drive: 'C', generation }).generation, generation);
  const input = { ...run, generation, measurement: { ...measured, generation } };
  assert.throws(() => summarizePhase(task.status().reservations[0], input));
  memory = { ...startMemory, commitLimitBytes: 18 * GiB, pageFileBytes: 6 * GiB };
  task.end(generation);
  const summary = summarizePhase(task.status().reservations[0], input);
  assert.deepEqual(summary, {
    before: startMemory, during: measured, after: memory,
    observation: { generation, conditions, plannedBytes: 3 * GiB, outcome: 'success', interference: 'clear',
      physicalBytes: 3 * GiB, commitBytes: 4 * GiB, complete: true },
  });
});

test('予約保留・直前保留・世代違いを実行中の不足と混ぜない', t => {
  const { job, options, volume } = setup(t);
  let memory = startMemory;
  options.measure = () => ({ volume, freeBytes: 60 * GiB, memory });
  const task = job('Held');
  const held = task.start(GiB, { memoryBytes: 8 * GiB });
  assert.equal(held.allowed, false);
  assert.deepEqual(task.status().reservations, []);
  assert.throws(() => summarizePhase(held, run));
  const { generation } = task.started(GiB, { memoryBytes: 3 * GiB });
  memory = { ...startMemory, availableBytes: GiB };
  assert.equal(task.measure('before', { drive: 'C', generation }).allowed, false);
  task.end(generation);
  assert.throws(() => summarizePhase(task.status().reservations[0], { ...run, generation, measurement: null }));
  assert.throws(() => summarizePhase({ ...row, generation }, run));
  assert.throws(() => summarizePhase(row, { ...run, measurement: { generation, ...measured } }));
  assert.equal(summarizePhase(row, { ...run, outcome: 'shortage' }).observation.outcome, 'shortage');
});

test('未取得、短時間、測定エラー、長い空白と終了時欠測を区別する', () => {
  const absent = summarizePhase(row, { ...run, measurement: null, outcome: 'interrupted' });
  assert.equal(absent.during, null);
  assert.equal(absent.observation.complete, false);
  assert.equal(absent.observation.outcome, 'interrupted');
  for (const missing of [0, 1]) {
    const summary = summarizePhase(row, { ...run, measurement: { generation, ...empty, missing } });
    assert.equal(summary.during?.missing, missing);
    assert.equal(summary.observation.physicalBytes, null);
    assert.equal(summary.observation.commitBytes, null);
    assert.equal(summary.observation.complete, false);
  }
  for (const change of [{ missing: 1 }, { maxGapMs: 2001 }]) {
    const summary = summarizePhase(row, { ...run, measurement: { generation, ...measured, ...change } });
    assert.equal(summary.observation.complete, false);
    assert.equal(summary.observation.commitBytes, 4 * GiB);
  }
  const partial = summarizePhase({ ...row, after: { memory: { sample: null, plannedBytes: 0 } } }, run);
  assert.equal(partial.after, null);
  assert.equal(partial.observation.complete, false);
  const reduced = summarizePhase(row, { ...run, measurement: { generation, ...measured,
    minAvailableBytes: 9 * GiB, peakCommittedBytes: 8 * GiB, maxGapMs: 2000 } });
  assert.equal(reduced.observation.complete, true);
  assert.equal(reduced.observation.physicalBytes, 0);
  assert.equal(reduced.observation.commitBytes, 0);
});

test('同じ工程でも環境・並列・キャッシュ・ビルド・依存を区別し、失敗や他作業の影響も残す', () => {
  for (const change of [{ phase: 'db' }, { phase: 'web' }, { phase: 'node' }, { phase: 'python' },
    { phase: 'review' }, { environment: 'wsl-arm64' }, { parallelism: 1 }, { cache: 'warm' },
    { build: 'incremental' }, { dependencies: 'lock2' }]) {
    const other = { ...conditions, ...change };
    const summary = summarizePhase(row, { ...run, conditions: other, outcome: 'failure', interference: 'present' });
    assert.deepEqual(summary.observation.conditions, other);
    assert.equal(summary.observation.outcome, 'failure');
    assert.equal(summary.observation.interference, 'present');
  }
  const unknown = summarizePhase(row, { ...run, outcome: 'unknown', interference: 'unknown' });
  assert.equal(unknown.observation.outcome, 'unknown');
  assert.equal(unknown.observation.interference, 'unknown');
});

test('入力とサンプルの整合を確かめ、自由記述や端末の追加情報を出力しない', () => {
  for (const change of [{ phase: 'a/b' }, { environment: '' }, { cache: 'a'.repeat(81) },
    { parallelism: 0 }, { parallelism: 1.5 }, { dependencies: null }, { build: undefined }])
    assert.throws(() => phaseConditions({ ...conditions, ...change }));
  for (const change of [{ outcome: 'held' }, { interference: true }, { measurement: undefined }])
    assert.throws(() => summarizePhase(row, { ...run, ...change }));
  for (const change of [{ samples: 0 }, { samples: -1 }, { missing: 0.5 }, { maxGapMs: '1' },
    { minAvailableBytes: -1 }, { peakCommittedBytes: null }, { minCommitHeadroomBytes: 2 ** 53 }])
    assert.throws(() => summarizePhase(row, { ...run, measurement: { generation, ...measured, ...change } }));
  for (const change of [{ memoryBytes: undefined }, { memoryBytes: GiB }, { before: null }, { after: before }])
    assert.throws(() => summarizePhase({ ...row, ...change }, run));
  const extra = { diagnostic: 'PRIVATE' };
  const summary = summarizePhase({ ...row, ...extra, before: { ...before, memory: {
    ...before.memory, sample: { ...startMemory, ...extra } } } },
  { ...run, ...extra, conditions: { ...conditions, ...extra }, measurement: { ...run.measurement, ...extra } });
  assert.deepEqual(summary, summarizePhase(row, run));
});

test('Windows では親が開始した子の実行中だけ測定し、終了済みの子は観測なしで返す',
  { skip: process.platform !== 'win32' }, () => {
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $start = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
      $start.UseShellExecute = $false
      $start.CreateNoWindow = $true
      $start.Arguments = '-NoProfile -NonInteractive -Command "Start-Sleep -Seconds 10"'
      $child = [Diagnostics.Process]::Start($start)
      try {
          $during = & ./scripts/Measure-SpacePhase.ps1 -Child $child -Generation ('a' * 64)
          $child.WaitForExit()
          $done = & ./scripts/Measure-SpacePhase.ps1 -Child $child -Generation ('a' * 64)
          if ($child.ExitCode -ne 0) { exit 2 }
          if ($during.samples -lt 1) { if ($during.missing -gt 0) { exit 3 }; exit 4 }
          if ($done.samples -ne 0 -or $done.missing -ne 0 -or $null -ne $done.peakCommittedBytes) { exit 5 }
          $during | ConvertTo-Json -Compress
      } finally { $child.Dispose() }
    `], { windowsHide: true, encoding: 'utf8' });
    const failures = new Map([[2, '子の異常終了'], [3, '計測エラーで観測なし'],
      [4, '初回観測前に終了'], [5, '終了した子を計測']]);
    assert.equal(result.status, 0, failures.get(result.status ?? -1));
    const measurement: unknown = JSON.parse(result.stdout);
    const summary = summarizePhase(row, { ...run, measurement });
    assert.ok(summary.during && summary.during.samples > 0);
  });
