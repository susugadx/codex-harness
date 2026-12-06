import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { code, physical } from './lab.mjs';
import { relativeName } from './target.mjs';

function directories(parent, match) {
  return readdirSync(parent, { withFileTypes: true }).filter(entry => match(entry.name)).map(entry => {
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('invalid review directory');
    return path.join(parent, entry.name);
  });
}

// runId は認定の識別子。対象の jobs/<job> と同様、台帳の寿命は runId に依存しない。
export function reviewDirectory(lab, runId, job) {
  if (!code(runId) || !code(job)) throw new Error('invalid review identity');
  const key = relativeName(job).toLowerCase();
  const control = physical(path.join(lab.root, 'control'));
  const matches = [];
  const findJob = parent => matches.push(...directories(parent, name => name.toLowerCase() === key));
  for (const run of directories(control, code)) {
    for (const work of directories(run, name => name.toLowerCase() === 'work')) findJob(work);
  }
  for (const root of directories(control, name => name.toLowerCase() === '.reviews')) {
    if (path.basename(root) !== '.reviews') throw new Error('invalid review directory');
    findJob(root);
  }
  if (matches.length > 1) throw new Error('ambiguous review history');
  // 新規の場合も同時に開始した全員が同じ絶対パスを選び、updateLedger の排他を共有する。
  if (!matches.length) return path.join(control, '.reviews', key);
  const directory = matches[0];
  for (const name of readdirSync(directory)) {
    // parent.lock の生成・解除は updateLedger が排他的に管理する。
    if (name.toLowerCase() === 'parent.lock' && name !== 'parent.lock') throw new Error('invalid review lock');
    if (name.toLowerCase() !== 'work.json') continue;
    const stat = lstatSync(path.join(directory, name));
    if (name !== name.toLowerCase() || !stat.isFile() || stat.nlink !== 1) throw new Error('invalid review ledger');
  }
  return directory;
}
