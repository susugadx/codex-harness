import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { renderDashboard } from './lib/dashboard.mjs';
import { statusItems } from './lib/orca-status.mjs';
import { unlinkedPath } from './lib/target.mjs';
import { readLedger, reviewModeOf, validId } from './lib/work.mjs';
import { ledgerRecord, validStart } from './lib/work-trials.mjs';

const control = 'dashboard-current.json';
const evidence = 'dashboard-review.json';

function optional<T>(read: () => T) {
  try { return read(); }
  catch { return null; }
}

function readRecord(dir: string, name: typeof control | typeof evidence): unknown {
  const path = unlinkedPath(join(dir, name), { kind: 'file' });
  const stat = lstatSync(path);
  if (stat.nlink !== 1 || stat.size > 2 ** 21) throw new Error();
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)));
}

function taskList(cli: string, runId: string): unknown {
  const output = execFileSync(cli, ['orchestration', 'task-list', '--environment', 'local', '--run', runId, '--json'],
    { cwd: dirname(cli), windowsHide: true, timeout: 10000, maxBuffer: 2 ** 21, stdio: ['ignore', 'pipe', 'ignore'] });
  const reply: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output));
  if (ledgerRecord(reply) && reply.ok === true) return reply.result;
}

function start([cliPath, runId, ledger, ...args]: string[]) {
  const live = args.length === 1 && args[0] === '--live';
  if ((!live && args.length) || !validId(runId) || !runId.startsWith('run_')) throw new Error();
  const cli = unlinkedPath(cliPath, { kind: 'file' });
  const dir = unlinkedPath(ledger, { kind: 'directory' });
  const first = readLedger(dir);
  if (!first) throw new Error();
  const { workId, start } = first;
  if (!validId(workId) || !validStart(reviewModeOf(first), start)) throw new Error();
  const selection = { runId, workId, start };
  function snapshot() {
    const run = optional(() => taskList(cli, runId));
    const work = optional(() => readLedger(dir));
    const current = optional(() => readRecord(dir, control));
    const record = optional(() => readRecord(dir, evidence));
    const items = statusItems(selection, { run, work, current, record });
    return renderDashboard({ title: workId + ' ／ ' + runId, updatedAt: new Date().toISOString(), items },
      live ? '自動更新' : '取得時点');
  }
  if (!live) {
    process.stdout.write(snapshot());
    return;
  }

  // メールは取得しない。親の台帳・検査の保存を契機に選択した Run の情報だけを取得する。
  const output = mkdtempSync(join(dir, 'dashboard-'));
  const page = join(output, 'index.html');
  function update() {
    const html = snapshot();
    const temp = join(output, randomUUID());
    writeFileSync(temp, html, { flag: 'wx', mode: 0o600 });
    renameSync(temp, page);
  }
  let timer: NodeJS.Timeout | undefined;
  const watcher = watch(dir, (event, file) => {
    if (file && !['work.json', control, evidence].includes(file)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      try { update(); }
      catch { stop(); }
    }, 150);
  });
  function stop() {
    clearTimeout(timer);
    watcher.close();
    fail();
  }
  watcher.on('error', stop);
  try {
    update();
    process.stdout.write(page + '\n');
  } catch { stop(); }
}

function fail() {
  process.stderr.write('開発状況を更新できません。入力と最終更新時刻を確認してください。\n');
  process.exitCode = 2;
}

try { start(process.argv.slice(2)); }
catch { fail(); }
