import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function relativeName(name) {
  if (typeof name !== 'string' || name.length > 500 || /[\\:\x00-\x1f*?"<>|]/u.test(name) ||
      name.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || p.toLowerCase() === '.git' ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p))) {
    throw new Error('invalid repository-relative path');
  }
  return name;
}

// Windows では cwd に置かれた git.exe を実行しない。標準の Git for Windows を使う。
export const gitExe = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles, 'Git', 'cmd', 'git.exe') : 'git';
function git(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  const output = execFileSync(gitExe, ['--no-replace-objects', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args],
    { cwd:root, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output);
}
function entries(raw) { return raw.split('\0').filter(Boolean); }
function splitEntry(record) {
  const tab = record.indexOf('\t');
  if (tab < 0) throw new Error('invalid Git record');
  return [relativeName(record.slice(tab + 1)), record.slice(0, tab)];
}
export function checkedFile(root, name) {
  let file = root;
  for (const part of relativeName(name).split('/')) {
    file = path.join(file, part);
    try {
      const entry = lstatSync(file);
      if (entry.isSymbolicLink()) throw new Error('linked target is unverified');
      if (entry.isFile() && file !== path.join(root,name)) return null;
    } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  const stat = lstatSync(file);
  if (stat.isDirectory()) return null;
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error('unsupported target file');
  return file;
}

// Index and raw worktree bytes have separate identities. A rename includes the old and new names.
export function targetIdentity(directory, scope) {
  const root = realpathSync.native(directory);
  if (realpathSync.native(git(root, ['rev-parse', '--show-toplevel']).replace(/\n$/, '')) !== root) throw new Error('expected Git root');
  if (!Array.isArray(scope) || !scope.length) throw new Error('explicit scope required');
  const paths = [...new Set(scope.map(relativeName))].sort();
  let base;
  try { base = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).trim(); }
  catch (error) {
    if (error.status !== 1) throw error;
    const ref = git(root, ['symbolic-ref', '--quiet', 'HEAD']).trim();
    try { git(root, ['show-ref', '--verify', '--quiet', ref]); throw new Error('unreadable Git base'); }
    catch (missing) { if (missing.status !== 1) throw missing; }
    base = 'unborn';
  }
  const head = new Map(base === 'unborn' ? [] : entries(git(root, ['ls-tree', '-r', '-z', base, '--', ...paths])).map(splitEntry));
  const index = new Map();
  for (const [name, fields] of entries(git(root, ['ls-files', '--stage', '-z', '--', ...paths])).map(splitEntry)) {
    if (index.has(name) || !fields.endsWith(' 0')) throw new Error('unmerged index');
    index.set(name, fields);
  }
  // add -N の空 blob と、本当にステージした空ファイルを区別する。
  const staged = entries(git(root, ['diff','--cached','--ita-invisible-in-index','--no-ext-diff','--no-textconv',
    '--no-renames','--name-only','-z','--',...paths])).map(relativeName).sort();
  const others = entries(git(root, ['ls-files', '--others', '--exclude-per-directory=.gitignore', '-z', '--', ...paths])).map(relativeName);
  const names = [...new Set([...head.keys(), ...index.keys(), ...others])].sort();
  if (!names.length || names.length > 10000) throw new Error('empty or oversized scope');
  if (paths.some(p => !names.some(n => n === p || n.startsWith(p + '/')))) throw new Error('scope missing or ignored');
  const records = names.map(name => {
    if ([head.get(name), index.get(name)].some(v => v && !/^100(644|755) /.test(v))) throw new Error('unsupported Git entry');
    const file = checkedFile(root, name);
    return [name, head.get(name) ?? null, index.get(name) ?? null,
      file ? sha256(readFileSync(file)) : null, file && process.platform !== 'win32' ? lstatSync(file).mode & 0o111 : 0];
  });
  return { base, targetId: sha256(JSON.stringify([2, base, paths, records, staged])), files: records.length };
}
