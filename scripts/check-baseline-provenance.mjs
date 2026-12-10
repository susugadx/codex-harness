import { readGit, relativeName, worktreeRoot } from './lib/target.mjs';

const commitId = /^[0-9a-f]{40}$/;

function runGit(root, args, input) {
  return readGit(root, args, { localOnly: true, input });
}

function requireBlobs(root, original, candidate) {
  const ids = [...new Set([...original.values(), ...candidate.values()].map(entry => entry.slice(-40)))];
  if (ids.length === 0) return;
  const types = runGit(root, ['cat-file', '--batch-check=%(objecttype)'], ids.join('\n') + '\n').trimEnd().split('\n');
  if (types.length !== ids.length || types.some(type => type !== 'blob')) {
    throw new Error('宣言ファイルの blob をローカルで確認できません');
  }
}

function requireCommit(root, commit) {
  if (!commitId.test(commit) || runGit(root, ['cat-file', '-t', commit]).trim() !== 'commit') {
    throw new Error('固定した Git コミットが必要です');
  }
}

function treeEntries(root, commit, paths) {
  const result = new Map();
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

function declaredPaths(manifest) {
  if (manifest.schemaVersion !== 1 || !manifest.origins || typeof manifest.origins !== 'object' ||
      Array.isArray(manifest.origins) || !Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    throw new Error('配布 manifest の形式を確認できません');
  }
  const paths = new Set();
  for (const artifact of manifest.artifacts) {
    if (typeof artifact?.origin !== 'string' || !Object.hasOwn(manifest.origins, artifact.origin)) {
      throw new Error('未定義の出典があります');
    }
    const root = relativeName(artifact.sourceRoot);
    if (!Array.isArray(artifact.files) || artifact.files.length === 0) {
      throw new Error('出典を確認する配布ファイルがありません');
    }
    for (const name of artifact.files) {
      const file = relativeName(name);
      if (artifact.origin === 'harnessBaseline') paths.add(root + '/' + file);
    }
  }
  return [...paths].sort();
}

try {
  if (process.argv.length !== 3) throw new Error('対象の完全なコミット SHA を指定してください');
  const target = process.argv[2];
  const root = worktreeRoot(process.cwd());
  requireCommit(root, target);
  // 配布入口と同じく UTF-8 BOM 付きの manifest を扱う。
  const manifestText = runGit(root, ['cat-file', 'blob', target + ':distribution/manifest.json']);
  const manifest = JSON.parse(manifestText.replace(/^\uFEFF+/, ''));
  const baseline = manifest.origins?.harnessBaseline?.revision;
  if (typeof baseline !== 'string') throw new Error('manifest の基準 SHA を確認できません');
  const paths = declaredPaths(manifest);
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
