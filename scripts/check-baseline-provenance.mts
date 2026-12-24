import { readGit, relativeName, worktreeRoot } from './lib/target.mjs';

const commitId = /^[0-9a-f]{40}$/;

function runGit(root: string, args: string[], input?: string) {
  return readGit(root, args, { localOnly: true, input });
}

function requireBlobs(root: string, original: ReadonlyMap<string, string>, candidate: ReadonlyMap<string, string>) {
  const ids = [...new Set([...original.values(), ...candidate.values()].map(entry => entry.slice(-40)))];
  if (ids.length === 0) return;
  const types = runGit(root, ['cat-file', '--batch-check=%(objecttype)'], ids.join('\n') + '\n').trimEnd().split('\n');
  if (types.length !== ids.length || types.some(type => type !== 'blob')) {
    throw new Error('宣言ファイルの blob をローカルで確認できません');
  }
}

function requireCommit(root: string, commit: string) {
  if (!commitId.test(commit) || runGit(root, ['cat-file', '-t', commit]).trim() !== 'commit') {
    throw new Error('固定した Git コミットが必要です');
  }
}

function treeEntries(root: string, commit: string, paths: readonly string[]) {
  const result = new Map<string, string>();
  // 連結パスは最大1001文字。Windows の argv 上限内で、宣言パス自身だけを読む。
  const batchSize = 24;
  for (let start = 0; start < paths.length; start += batchSize) {
    const batch = paths.slice(start, start + batchSize);
    const records = runGit(root, ['ls-tree', '--full-tree', '-z', commit, '--', ...batch]).split('\0');
    for (const record of records) {
      const delimiter = record.indexOf('\t');
      const entry = record.slice(0, delimiter);
      if (/^100(644|755) blob [0-9a-f]{40}$/.test(entry)) result.set(record.slice(delimiter + 1), entry);
    }
  }
  return result;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function list(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function readManifest(text: string) {
  const manifest: unknown = JSON.parse(text.replace(/^\uFEFF+/, ''));
  if (!object(manifest) || manifest.schemaVersion !== 1 || !object(manifest.origins) ||
      !list(manifest.artifacts) || manifest.artifacts.length === 0) {
    throw new Error('配布 manifest の形式を確認できません');
  }
  const source = manifest.origins.harnessBaseline;
  if (!object(source) || typeof source.revision !== 'string') throw new Error('manifest の基準 SHA を確認できません');
  const paths = new Set<string>();
  for (const artifact of manifest.artifacts) {
    if (!object(artifact) || typeof artifact.origin !== 'string' || !Object.hasOwn(manifest.origins, artifact.origin)) {
      throw new Error('未定義の出典があります');
    }
    const root = relativeName(artifact.sourceRoot);
    if (!list(artifact.files) || artifact.files.length === 0) {
      throw new Error('出典を確認する配布ファイルがありません');
    }
    for (const name of artifact.files) {
      const file = relativeName(name);
      if (artifact.origin === 'harnessBaseline') paths.add(root + '/' + file);
    }
  }
  return { baseline: source.revision, paths: [...paths].sort() };
}

try {
  if (process.argv.length !== 3) throw new Error('対象の完全なコミット SHA を指定してください');
  const target = process.argv[2];
  const root = worktreeRoot(process.cwd());
  requireCommit(root, target);
  // 配布入口と同じく UTF-8 BOM 付きの manifest を扱う。
  const manifestText = runGit(root, ['cat-file', 'blob', target + ':distribution/manifest.json']);
  const { baseline, paths } = readManifest(manifestText);
  requireCommit(root, baseline);
  const original = treeEntries(root, baseline, paths);
  const candidate = treeEntries(root, target, paths);
  requireBlobs(root, original, candidate);
  const differences = paths.filter(name =>
    !original.has(name) || !candidate.has(name) || original.get(name) !== candidate.get(name));
  const status = differences.length ? 'mismatch' : 'matched';
  console.log(JSON.stringify({ status, target, baseline, checkedFiles: paths.length, differences }));
  process.exitCode = differences.length ? 1 : 0;
} catch {
  console.log(JSON.stringify({ status: 'unverified' }));
  process.exitCode = 2;
}
