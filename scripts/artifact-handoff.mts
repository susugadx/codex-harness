import { spawnSync } from 'node:child_process';
import type { BigIntStats } from 'node:fs';
import {
  closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync,
  readlinkSync, readSync, renameSync, rmdirSync, rmSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { checkedFile, LocalPathError, localPath, relativeName, sha256, unlinkedPath, worktreeIdentity } from './lib/target.mjs';
import { readLedger, validId } from './lib/work.mjs';

const maxBytes = 32 * 1024;
const candidateLimit = 100;
const entryLimit = 1024;
const depthLimit = 4;
const publishedId = /^[a-z][a-z0-9_-]{0,47}$/;
const digestPattern = /^[0-9a-f]{64}$/;
// Keep a leading BOM in the decoded text so registration retains the saved bytes.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const win = process.platform === 'win32';

interface Identity {
  work: string; attempt: string; kind: string;
}
interface SaveOptions extends Identity {
  ledger: string; format: string; project?: string; 'bridge-exe'?: string; 'bridge-config'?: string; sha256?: string;
}
interface Connection {
  project_id: string; exe: string; config: string;
}
type Metadata = ReturnType<typeof workReference> & { format: 'md' | 'txt' };
type RegistrationFailure = 'bridge_paths_unavailable' | 'bridge_process_error' | 'bridge_timeout' |
  'bridge_rejected' | 'bridge_response_invalid';
type Publication = 'not_attempted' | 'rejected' | 'unconfirmed';

class ArtifactError extends Error {
  readonly candidates?: string[];
  constructor(message: string, candidates?: string[]) {
    super(message);
    this.candidates = candidates;
  }
}

function requireValue(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new ArtifactError(reason);
}

function containsPath(dir: string, file: string) {
  return file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

function readBytes(fd: number) {
  const data = Buffer.alloc(maxBytes + 1);
  let used = 0;
  while (used < data.length) {
    const length = readSync(fd, data, used, data.length - used, null);
    if (!length) break;
    used += length;
  }
  requireValue(used <= maxBytes, 'text_too_large');
  return data.subarray(0, used);
}

function readText(data: Buffer) {
  let text;
  try { text = utf8.decode(data); }
  catch { throw new ArtifactError('invalid_utf8'); }
  requireValue(text.trim().length > 0 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text), 'invalid_text');
  return text;
}

function readSingleFile(file: string) {
  const before = lstatSync(file, { bigint: true });
  requireValue(before.isFile() && before.nlink === 1n, 'regular_single_link_file_required');
  requireValue(before.size <= BigInt(maxBytes), 'text_too_large');
  const fd = openSync(file, 'r');
  const sameFile = (stat: BigIntStats) => stat.isFile() && stat.nlink === 1n && stat.dev === before.dev && stat.ino === before.ino &&
    stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
  try {
    requireValue(sameFile(fstatSync(fd, { bigint: true })), 'file_changed');
    const data = readBytes(fd);
    requireValue(data.length === Number(before.size) && sameFile(fstatSync(fd, { bigint: true })) &&
      sameFile(lstatSync(file, { bigint: true })), 'file_changed');
    return data;
  } finally {
    closeSync(fd);
  }
}

function workReference(values: Identity) {
  requireValue(validId(values.work) && validId(values.attempt) && publishedId.test(values.kind), 'invalid_artifact_identity');
  return { work_id: values.work, attempt_id: values.attempt, kind: values.kind };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function reservedAttempt(rows: unknown, attemptId: string) {
  if (rows == null) return;
  if (!Array.isArray(rows)) throw new Error('invalid attempts');
  // 従来の find と同じく、最初の一致までに読めない行があればそこで止める。
  const entries: unknown[] = rows;
  for (const row of entries) {
    if (row == null) throw new Error('invalid attempt');
    if (isObject(row) && row.id === attemptId) return row;
  }
}

function requireReservedWork(directory: string, work: ReturnType<typeof workReference>) {
  const { root, id } = worktreeIdentity(process.cwd());
  requireValue(!containsPath(root, directory) && !containsPath(directory, root), 'ledger_must_be_outside_worktree');
  const ledger = readLedger(directory);
  const attempt = reservedAttempt(ledger?.attempts, work.attempt_id);
  requireValue(ledger?.workId === work.work_id && attempt?.artifactWorktree === root &&
    attempt.artifactWorktreeId === id, 'artifact_attempt_worktree_mismatch');
  return root;
}

function errorCode(error: unknown) {
  return isObject(error) ? error.code : undefined;
}

function saveFile(file: string, data: Buffer) {
  const destination = path.dirname(file);
  const existing = lstatSync(destination, { throwIfNoEntry: false });
  if (existing) {
    requireValue(existing.isDirectory(), 'artifact_version_invalid');
    if (lstatSync(file, { throwIfNoEntry: false })) return;
    // Only an empty directory can be removed. A concurrent publication or foreign contents are kept.
    try { rmdirSync(destination); }
    catch (error) {
      const code = errorCode(error);
      if (code === 'ENOTEMPTY' || code === 'EEXIST') return;
      // Windows can report EPERM when a concurrent saver removes the empty version.
      // Keep genuine removal failures and let the caller validate any published file.
      if (win && code === 'EPERM') {
        const remaining = lstatSync(destination, { throwIfNoEntry: false });
        if (remaining) {
          if (remaining.isDirectory() && lstatSync(file, { throwIfNoEntry: false })) return;
          throw error;
        }
      } else if (code !== 'ENOENT') throw error;
    }
  }
  const temp = mkdtempSync(path.join(path.dirname(destination), '.save-'));
  const pending = path.join(temp, path.basename(file));
  try {
    writeFileSync(pending, data, { flag: 'wx', mode: 0o600, flush: true });
    // A published directory is nonempty, so another rename cannot replace it.
    try { renameSync(temp, destination); }
    catch (error) { if (!lstatSync(destination, { throwIfNoEntry: false })) throw error; }
  } finally {
    rmSync(pending, { force: true });
    try { rmdirSync(temp); }
    catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  }
}

function configuredConnection(values: SaveOptions): Connection | null {
  const { project, 'bridge-exe': executable, 'bridge-config': config } = values;
  if (project === undefined && executable === undefined && config === undefined) return null;
  requireValue(project && executable && config && publishedId.test(project), 'registration_options_required');
  // Keep the supplied spelling independent of file existence and filesystem casing.
  const exe = localPath(executable);
  requireValue(!win || path.extname(exe).toLowerCase() === '.exe', 'bridge_executable_required');
  return { project_id: project, exe, config: localPath(config) };
}

function register(connection: Connection, cwd: string, metadata: Metadata, text: string) {
  const { project_id, exe, config } = connection;
  function failed(reason: RegistrationFailure, publication: Publication = 'unconfirmed') {
    return { status: 'failed', project_id, reason, publication } as const;
  }
  let child;
  try {
    unlinkedPath(exe, { kind: 'file' });
    unlinkedPath(config, { kind: 'file' });
  } catch {
    return failed('bridge_paths_unavailable', 'not_attempted');
  }
  try {
    child = spawnSync(exe, ['register-artifact', '-config', config, '-project', project_id], {
      cwd, shell: false, timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024,
      windowsHide: true, input: Buffer.from(JSON.stringify({ ...metadata, text }), 'utf8')
    });
  } catch {
    return failed('bridge_process_error');
  }
  if (errorCode(child.error) === 'ETIMEDOUT') return failed('bridge_timeout');
  if (child.error) return failed('bridge_process_error', child.pid ? 'unconfirmed' : 'not_attempted');
  if (child.status === 1 && child.stdout?.length === 0 && child.stderr?.toString('utf8').trimEnd() === '対象を取得できません') {
    return failed('bridge_rejected', 'rejected');
  }
  if (child.status !== 0) return failed('bridge_process_error');
  let reply: unknown;
  try { reply = JSON.parse(utf8.decode(child.stdout)); }
  catch { return failed('bridge_response_invalid'); }
  if (!isObject(reply) || reply.project_id !== project_id || typeof reply.artifact_id !== 'string' ||
      !/^a-[0-9a-f]{32}$/.test(reply.artifact_id) ||
      Object.entries(metadata).some(([key, value]) => reply[key] !== value)) {
    return failed('bridge_response_invalid');
  }
  return { status: 'registered', project_id, artifact_id: reply.artifact_id } as const;
}

function versionFile(directory: string, hash: string, format: Metadata['format']) {
  const version = path.join(directory, hash);
  const entry = lstatSync(version, { throwIfNoEntry: false });
  requireValue(entry, 'artifact_version_not_found');
  requireValue(entry.isDirectory(), 'artifact_version_invalid');
  const file = path.join(version, 'artifact.' + format);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  requireValue(stat, 'artifact_version_incomplete');
  requireValue(stat.isFile() && stat.nlink === 1, 'artifact_version_invalid');
  return file;
}

function soleVersion(directory: string) {
  const entries = opendirSync(directory);
  const candidates = [];
  let visited = 0;
  try {
    for (let entry; (entry = entries.readSync());) {
      requireValue(++visited <= entryLimit, 'artifact_version_scan_limit');
      if (digestPattern.test(entry.name)) candidates.push(entry.name);
    }
  } finally { entries.closeSync(); }
  if (candidates.length > 1) throw new ArtifactError('artifact_version_ambiguous', candidates.sort());
  requireValue(candidates.length === 1, 'artifact_version_not_found');
  return candidates[0];
}

function scopeDirectory(ledger: string, metadata: Metadata, connection: Connection | null, retry: boolean) {
  const key = sha256(JSON.stringify([metadata, connection]));
  const root = path.join(ledger, 'artifacts');
  const scope = path.join(root, key);
  for (const directory of [root, scope]) {
    if (!retry) {
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
    }
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    requireValue(entry, 'artifact_scope_not_found');
    requireValue(entry.isDirectory(), 'artifact_scope_invalid');
    unlinkedPath(directory, { kind: 'directory' });
  }
  return scope;
}

function saveOrRetry(values: SaveOptions, retry: boolean) {
  const work = workReference(values);
  requireValue(values.format === 'md' || values.format === 'txt', 'invalid_artifact_format');
  const metadata: Metadata = { ...work, format: values.format };
  const ledger = unlinkedPath(values.ledger, { kind: 'directory' });
  const cwd = requireReservedWork(ledger, work);
  const connection = configuredConnection(values);
  requireValue(!retry || connection, 'retry_requires_registration');
  requireValue(values.sha256 === undefined || digestPattern.test(values.sha256), 'invalid_sha256');
  requireValue(retry || !connection || values.sha256 !== undefined, 'publication_sha256_required');
  const draft = retry ? undefined : readBytes(0);
  const draftHash = draft ? sha256(draft) : undefined;
  if (draft) {
    readText(draft);
    requireValue(values.sha256 === undefined || values.sha256 === draftHash, 'input_sha256_mismatch');
  }
  const directory = scopeDirectory(ledger, metadata, connection, retry);
  const hash = draftHash ?? values.sha256 ?? soleVersion(directory);
  if (draft) saveFile(path.join(directory, hash, 'artifact.' + metadata.format), draft);
  const file = versionFile(directory, hash, metadata.format);
  const saved = readSingleFile(unlinkedPath(file));
  requireValue(sha256(saved) === hash && (!draft || saved.equals(draft)), 'saved_bytes_mismatch');
  const text = readText(saved);
  const registration = connection ? register(connection, cwd, metadata, text) : { status: 'not_requested' } as const;
  return {
    ...metadata, local: { status: 'saved', file, sha256: hash, bytes: saved.length }, registration
  };
}

function homeComparisonPaths() {
  const home = localPath(homedir());
  const parent = unlinkedPath(path.dirname(home), { kind: 'directory' });
  const entry = path.join(parent, path.basename(home));
  if (!lstatSync(entry).isSymbolicLink()) return [unlinkedPath(entry, { kind: 'directory' })];

  // Resolve only the home leaf for containment. Reject UNC/device targets before probing them.
  let destination = readlinkSync(entry);
  if (win && /^\\\\\?\\[a-z]:[\\/]/i.test(destination)) destination = destination.slice(4);
  return [entry, unlinkedPath(destination, { kind: 'directory' })];
}

function candidateRoot(value: string) {
  const root = unlinkedPath(value, { kind: 'directory' });
  requireValue(root !== path.parse(root).root && !homeComparisonPaths().some(home => containsPath(root, home)),
    'dedicated_candidate_directory_required');
  return root;
}

function formatOf(file: string) {
  return { '.md': 'md', '.txt': 'txt' }[path.extname(file).toLowerCase()];
}

function candidateName(file: string) {
  requireValue(!relativeName(file).split('/').some(part => part.startsWith('.')), 'hidden_candidate_path');
  return file;
}

function scanCandidates(values: { root: string }) {
  const root = candidateRoot(values.root);
  const candidates: { file: string; bytes: number }[] = [];
  let visited = 0;
  let truncated = false;
  function walk(directory: string, prefix: string, depth: number) {
    const entries = opendirSync(directory);
    try {
      for (let entry; (entry = entries.readSync());) {
        if (visited >= entryLimit || candidates.length >= candidateLimit) {
          truncated = true;
          return;
        }
        visited++;
        const name = prefix + entry.name;
        try { candidateName(name); }
        catch { continue; }
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (depth < depthLimit) walk(unlinkedPath(full, { kind: 'directory' }), name + '/', depth + 1);
          else truncated = true;
        } else if (entry.isFile() && formatOf(name)) {
          const stat = lstatSync(full);
          if (stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= maxBytes) {
            candidates.push({ file: name, bytes: stat.size });
          }
        }
        if (visited >= entryLimit || candidates.length >= candidateLimit) {
          truncated = true;
          return;
        }
      }
    } finally { entries.closeSync(); }
  }
  walk(root, '', 0);
  return { root, candidates: candidates.sort((a, b) => a.file.localeCompare(b.file)), truncated };
}

function draftGrant(values: Identity & { root: string; file: string; id: string }) {
  const work = workReference(values);
  requireValue(publishedId.test(values.id) && !values.id.startsWith('a-'), 'invalid_manual_artifact_id');
  const root = candidateRoot(values.root);
  const name = candidateName(values.file);
  requireValue(formatOf(name), 'invalid_artifact_format');
  const file = checkedFile(root, name);
  requireValue(file, 'artifact_file_not_found');
  const data = readSingleFile(unlinkedPath(file));
  readText(data);
  return { id: values.id, file, sha256: sha256(data), ...work };
}

function parse<R extends string, O extends string = never>(
  args: string[], required: readonly R[], optional: readonly O[] = []
) {
  const options = Object.fromEntries([...required, ...optional].map(name => [name, { type: 'string' }] as const));
  function hasRequired(values: { [key: string]: string | undefined }): values is Record<R, string> & Partial<Record<O, string>> {
    return required.every(key => values[key]);
  }
  try {
    const { values, tokens } = parseArgs({ options, args, tokens: true });
    const keys = tokens.map(token => token.kind === 'option' ? token.name : undefined);
    requireValue(new Set(keys).size === keys.length && hasRequired(values), 'invalid_options');
    return values;
  } catch {
    throw new ArtifactError('invalid_options');
  }
}

function run([command, ...args]: string[]) {
  const identity = ['work', 'attempt', 'kind'] as const;
  const save = ['ledger', ...identity, 'format'] as const;
  const connection = ['project', 'bridge-exe', 'bridge-config'] as const;
  switch (command) {
    case 'save': return saveOrRetry(parse(args, save, [...connection, 'sha256']), false);
    case 'retry': return saveOrRetry(parse(args, [...save, ...connection], ['sha256']), true);
    case 'candidates': return scanCandidates(parse(args, ['root']));
    case 'draft-grant': return draftGrant(parse(args, ['root', 'file', 'id', ...identity]));
    default: throw new ArtifactError('unknown_command');
  }
}

try {
  const result = run(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  if ('registration' in result && result.registration.status === 'failed') process.exitCode = 2;
} catch (error) {
  const known = error instanceof ArtifactError || error instanceof LocalPathError;
  const report: { error: string; candidate_sha256?: string[] } = {
    error: known ? error.message : 'artifact_operation_failed'
  };
  if (error instanceof ArtifactError && error.candidates) report.candidate_sha256 = error.candidates;
  process.stdout.write(JSON.stringify(report) + '\n');
  process.exitCode = 1;
}
