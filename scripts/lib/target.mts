import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 台帳上の同一性を照合するときだけ、入れ子も含めオブジェクトのキー順を無視する。
// 配列の順序は保つ。承認・証拠や記録全体のハッシュには適用しない。
export function sortedJsonHash(data: unknown) {
  return sha256(JSON.stringify(data, (_, value: unknown) =>
    isObject(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value));
}

export function relativeName(name: unknown) {
  if (typeof name !== 'string' || name.length > 500 || /[\\:\x00-\x1f*?"<>|]/u.test(name) ||
      name.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || p.toLowerCase() === '.git' ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p))) {
    throw new Error('invalid repository-relative path');
  }
  return name;
}

const win = process.platform === 'win32';

export class LocalPathError extends Error {}

export function localPath(value: unknown, { allowRelative = false } = {}) {
  if (typeof value !== 'string' || !value.length || (!allowRelative && !path.isAbsolute(value)) ||
      /[\x00-\x1f]/u.test(value)) {
    throw new LocalPathError('absolute_local_path_required');
  }
  if (win) {
    const root = path.parse(value).root;
    const tail = value.slice(root.length);
    if ((root && !/^[a-z]:[\\/]$/i.test(root)) || /[:*?"<>|]/u.test(tail) ||
        tail.split(/[\\/]/).some(part => part !== '.' && part !== '..' &&
          (/[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(part)))) {
      throw new LocalPathError('absolute_local_path_required');
    }
  }
  return path.resolve(value);
}

type PathKind = 'directory' | 'file';
export function unlinkedPath(value: unknown, { kind, create = false }: { kind?: PathKind; create?: boolean } = {}) {
  const file = localPath(value);
  const root = path.parse(file).root;
  const parts = file.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (let index = 0; index <= parts.length; index++) {
    if (index) current = path.join(current, parts[index - 1]);
    if (create && index && !lstatSync(current, { throwIfNoEntry: false })) {
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if (!isObject(error) || error.code !== 'EEXIST') throw error; }
    }
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) throw new LocalPathError('linked_path');
    if ((index < parts.length || kind === 'directory') && !stat.isDirectory()) {
      throw new LocalPathError('directory_required');
    }
    if (index === parts.length && kind === 'file' && !stat.isFile()) {
      throw new LocalPathError('regular_file_required');
    }
  }
  return localPath(realpathSync.native(file));
}

// Windows では cwd に置かれた git.exe を実行しない。標準の Git for Windows を使う。
function windowsGit() {
  const folder = process.env.ProgramFiles;
  if (!folder) throw new Error('ProgramFiles is required');
  return path.join(folder, 'Git', 'cmd', 'git.exe');
}
export const gitExe = win ? windowsGit() : 'git';
type GitOptions = { localOnly?: boolean; input?: string | Uint8Array };
function git(root: string, args: readonly string[], { localOnly = false, input }: GitOptions = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (localOnly) {
    env.GIT_NO_LAZY_FETCH = '1';
    env.GIT_ALLOW_PROTOCOL = '';
  }
  const output = execFileSync(gitExe, ['--no-replace-objects', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args],
    { cwd:root, env, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output);
}
export { git as readGit };
function entries(raw: string) { return raw.split('\0').filter(Boolean); }
function splitEntry(record: string): [name: string, fields: string] {
  const tab = record.indexOf('\t');
  if (tab < 0) throw new Error('invalid Git record');
  return [relativeName(record.slice(tab + 1)), record.slice(0, tab)];
}
export function checkedFile(root: string, name: string) {
  let file = root;
  const full = path.join(root, relativeName(name));
  for (const part of name.split('/')) {
    file = path.join(file, part);
    try {
      const entry = lstatSync(file);
      if (entry.isSymbolicLink()) throw new Error('linked target is unverified');
      if (!entry.isDirectory() && file !== full) return null;
    } catch (e) { if (isObject(e) && e.code === 'ENOENT') return null; throw e; }
  }
  const stat = lstatSync(file);
  if (stat.isDirectory()) return null;
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error('unsupported target file');
  return file;
}

export function worktreeRoot(directory: string) {
  const root = realpathSync.native(directory);
  if (realpathSync.native(git(root, ['rev-parse', '--show-toplevel']).replace(/\n$/, '')) !== root) throw new Error('expected Git root');
  return root;
}

function gitPointer(file: string, prefix: string, base: string, kind: PathKind) {
  const checked = unlinkedPath(file, { kind: 'file' });
  if (lstatSync(checked).size > 8192) throw new Error('invalid Git directory pointer');
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(checked));
  const value = raw.replace(/\r?\n$/, '');
  if (!value.startsWith(prefix) || !value.slice(prefix.length)) throw new Error('invalid Git directory pointer');
  const pointer = value.slice(prefix.length);
  const absolute = path.isAbsolute(pointer);
  if (!absolute && path.parse(pointer).root) throw new Error('invalid Git directory pointer');
  const components = pointer.slice(path.parse(pointer).root.length).split(win ? /[\\/]/ : '/');
  const dot = (part: string) => part === '.' || part === '..';
  const firstName = absolute ? 0 : components.findIndex(part => !dot(part));
  // Git handles the original pointer, so lexical normalization must not skip an intervening link.
  if (firstName >= 0 && components.slice(firstName).some(dot)) throw new Error('invalid Git directory pointer');
  return unlinkedPath(absolute ? pointer : path.resolve(base, pointer), { kind });
}

function worktreeStorage(directory: string) {
  const root = unlinkedPath(directory, { kind: 'directory' });
  const marker = unlinkedPath(path.join(root, '.git'));
  const admin = lstatSync(marker).isDirectory() ? marker : gitPointer(marker, 'gitdir: ', root, 'directory');
  const commonPointer = path.join(admin, 'commondir');
  const common = lstatSync(commonPointer, { throwIfNoEntry: false })
    ? gitPointer(commonPointer, '', admin, 'directory') : admin;
  if (admin !== common && gitPointer(path.join(admin, 'gitdir'), '', admin, 'file') !== marker) {
    throw new Error('unregistered Git worktree');
  }
  for (const name of ['objects', 'refs']) unlinkedPath(path.join(common, name), { kind: 'directory' });
  unlinkedPath(path.join(admin, 'HEAD'), { kind: 'file' });
  for (const optional of [path.join(common, 'config'), path.join(admin, 'config.worktree')]) {
    if (lstatSync(optional, { throwIfNoEntry: false })) unlinkedPath(optional, { kind: 'file' });
  }
  const reported = git(root, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-dir', '--git-common-dir']).replace(/\n$/, '').split('\n');
  if (reported.length !== 3 || reported.some((value, index) =>
    unlinkedPath(value, { kind: 'directory' }) !== [root, admin, common][index])) {
    throw new Error('invalid Git administration paths');
  }
  return [root, marker, admin, common];
}

// A worktree can be removed and recreated at the same path and with the same Git registration name.
export function worktreeIdentity(directory: string) {
  const locations = worktreeStorage(directory);
  const storage = locations.map(value => {
    const stat = lstatSync(value, { bigint: true });
    if ((!stat.isDirectory() && !stat.isFile()) || stat.ino === 0n) throw new Error('unverified worktree storage');
    return [value, stat.dev.toString(), stat.ino.toString(), stat.birthtimeNs.toString()];
  });
  return { root: locations[0], id: sha256(JSON.stringify(storage)) };
}

// 作業ツリーとの比較は子の Git や clean/process を呼び得る。親の index と設定だけで先に止める。
function checkWorktreeComparison(run: (args: string[], input?: string) => string) {
  const index = entries(run(['ls-files', '--stage', '-z']));
  if (index.some(entry => entry.startsWith('160000 '))) throw new Error('unsupported Git submodule');
  const filters = new Set<string>();
  for (const key of entries(run(['config', '--includes', '--name-only', '--null', '--list']))) {
    const match = /^filter\.(.+)\.(clean|process)$/s.exec(key);
    if (match) filters.add(match[1]);
  }
  if (!filters.size) return;
  const names = run(['ls-files', '--cached', '-z']);
  const rows = run(['check-attr', '--stdin', '-z', 'filter'], names).split('\0');
  for (let i = 2; i < rows.length; i += 3) {
    if (filters.has(rows[i])) throw new Error('external Git filter requires review');
  }
}

// 当初基準からの累積差分と HEAD からの未コミット差分を区別する。
export function editSnapshot(root: string, base: string) {
  if (typeof base !== 'string' || !/^[a-f0-9]{40}$/.test(base)) throw new Error('invalid edit base');
  const run = (args: string[], input?: string) => git(root, args, { localOnly: true, input });
  run(['merge-base', '--is-ancestor', base, 'HEAD']);
  checkWorktreeComparison(run);
  const flags = ['--ignore-submodules=none', '--no-ext-diff', '--no-textconv', '--no-renames', '-z'];
  if (run(['diff', ...flags, '--name-only', '--']) ||
      run(['ls-files', '--others', '--exclude-per-directory=.gitignore', '-z']))
    throw new Error('unstaged or untracked edits');
  const diff = (ref: string) => entries(run(['diff', '--cached', ...flags, '--raw', '--no-abbrev', ref, '--']));
  return { cumulative: indexChanges(root, diff(base), false), staged: indexChanges(root, diff('HEAD'), true) };
}

export type EditChange = [name: string, hash: string | null];
export type StagedChange = [name: string, hash: string];
function indexChanges(root: string, rows: string[], staged: true): StagedChange[];
function indexChanges(root: string, rows: string[], staged: false): EditChange[];
function indexChanges(root: string, rows: string[], staged: boolean) {
  const changes: EditChange[] = [];
  for (let i = 0; i < rows.length; i += 2) {
    const name = relativeName(rows[i + 1]);
    const fields = /^:(?:100644|100755|000000) (100644|100755|000000) [a-f0-9]+ ([a-f0-9]+) [AMD]$/.exec(rows[i]);
    if (!fields) throw new Error('unsupported edit');
    // 大小だけの改名では旧名でも新しい実体を開ける。削除側は index の旧名で判定する。
    const deleted = fields[1] === '000000';
    const file = deleted ? null : checkedFile(root, name);
    if (!deleted && !file) throw new Error('missing edit');
    // HEAD 側は削除元を含む旧新の mode と blob も照合する。
    const bytes = file ? sha256(readFileSync(file)) : null;
    const hash = sha256(JSON.stringify([rows[i], bytes]));
    changes.push([name, deleted && !staged ? null : hash]);
  }
  return changes;
}

// Index and raw worktree bytes have separate identities. A rename includes the old and new names.
export function targetIdentity(directory: string, scope: readonly string[]) {
  const root = worktreeRoot(directory);
  if (!Array.isArray(scope) || !scope.length) throw new Error('explicit scope required');
  const paths = [...new Set(scope.map(relativeName))].sort();
  let base: string;
  try { base = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).trim(); }
  catch (error) {
    if (!isObject(error) || error.status !== 1) throw error;
    const ref = git(root, ['symbolic-ref', '--quiet', 'HEAD']).trim();
    try { git(root, ['show-ref', '--verify', '--quiet', ref]); throw new Error('unreadable Git base'); }
    catch (missing) { if (!isObject(missing) || missing.status !== 1) throw missing; }
    base = 'unborn';
  }
  const head = new Map(base === 'unborn' ? [] : entries(git(root, ['ls-tree', '-r', '-z', base, '--', ...paths])).map(splitEntry));
  const index = new Map<string, string>();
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
