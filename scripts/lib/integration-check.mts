import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { editSnapshot, readGit, relativeName, targetIdentity, worktreeRoot } from './target.mjs';
import { finish } from './work.mjs';
import { digest, ledgerRecord, list } from './work-trials.mjs';
import { hasText, reportFields, type Finding } from './review-sources.mjs';
import type { EvidenceInput } from './review-checks.mjs';

interface Entry { mode: string; blob: string }
interface Change { path: string; before: Entry | null; after: Entry | null }
interface Fixed {
  base: string; tree: string; targetId: string; changes: Change[];
}
const oid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);

function changedFiles(root: string, base: string, tree: string) {
  const raw = readGit(root, ['diff-tree', '--raw', '-r', '-z', '--no-commit-id', '--no-renames',
    '--no-abbrev', '--ignore-submodules=none', '--no-ext-diff', '--no-textconv', base, tree, '--'], { localOnly: true });
  const rows = raw.split('\0');
  if (rows.pop() !== '' || rows.length % 2) throw new Error('incomplete tree diff');
  const changes = new Map<string, Change>();
  for (let i = 0; i < rows.length; i += 2) {
    const fields = /^:(100644|100755|000000) (100644|100755|000000) ([a-f0-9]{40}) ([a-f0-9]{40}) [AMD]$/.exec(rows[i]);
    if (!fields) throw new Error('unsupported tree entry');
    const path = relativeName(rows[i + 1]);
    if (changes.has(path)) throw new Error('duplicate path');
    const before = fields[1] === '000000' ? null : { mode: fields[1], blob: fields[3] };
    const after = fields[2] === '000000' ? null : { mode: fields[2], blob: fields[4] };
    changes.set(path, { path, before, after });
  }
  return [...changes.keys()].sort().map(path => changes.get(path)!);
}

// 固定時に保存した write-tree の出力を読む。ここでは index やオブジェクトを作らない。
export function reviewTarget(directory: string, base: string, tree: string, targetId: string,
  scope: readonly string[]): Fixed {
  if (!oid(base) || !oid(tree) || !digest(targetId)) throw new Error('invalid target');
  const root = worktreeRoot(directory);
  const objectType = (id: string) => readGit(root, ['cat-file', '-t', id], { localOnly: true }).trim();
  if (objectType(base) !== 'commit' || objectType(tree) !== 'tree') throw new Error('invalid target');
  const { cumulative, staged } = editSnapshot(root, base);
  if (targetIdentity(root, scope).targetId !== targetId) throw new Error('review target changed');
  // 先行 commit を含む全差分と、基準との差を相殺したステージの両方を覆う。
  // HEAD で既に削除されたパスは対象 ID の HEAD と旧ツリーで照合する。
  for (const [path, hash] of [...cumulative, ...staged]) {
    if (hash !== null && !scope.some(name => path === name || path.startsWith(name + '/')))
      throw new Error('change outside review scope');
  }
  readGit(root, ['diff-index', '--cached', '--quiet', '--ignore-submodules=none',
    '--no-ext-diff', '--no-textconv', tree, '--'], { localOnly: true });
  const changes = changedFiles(root, base, tree);
  if (!changes.length) throw new Error('empty review target');
  return { base, tree, targetId, changes };
}

interface Retrieved {
  path: string; before: Uint8Array | null; after: Uint8Array | null;
}
function matches(entry: Entry | null, bytes: Uint8Array | null) {
  if (entry === null) return bytes === null;
  return bytes instanceof Uint8Array && createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes)
    .digest('hex') === entry.blob;
}

// 全文を取得した側で比較し、保存用には不足したパスだけを返す。
export function missingReviewPaths(fixed: Fixed, retrieved: readonly Retrieved[]) {
  const missing = new Map(fixed.changes.map(change => [change.path, change]));
  const seen = new Set<string>();
  for (const row of retrieved) {
    const change = missing.get(row.path);
    if (!change || seen.has(row.path)) throw new Error('unexpected or duplicate path');
    seen.add(row.path);
    if (matches(change.before, row.before) && matches(change.after, row.after)) missing.delete(row.path);
  }
  return [...missing.keys()];
}

interface Pull { repo: string; number: number; base: string; head: string; branch: string }
interface Commit { sha: string; tree: string; parents: string[] }
interface Run {
  repo: string; event: string; ref: string; sha: string; evidence: string;
  jobs: { name: string; conclusion: string }[];
}
interface IntegrationEvidence {
  fixed: Fixed;
  local: { targetId: string; rawRef: string; retrieved: readonly Retrieved[] };
  previous: readonly Finding[];
  expected: Pull;
  current: Pull & { state: string; mergeable: boolean; merge: Commit };
  requiredJobs: string[];
  ci: Run;
  reflected?: { pull: Pull; state: string; method: 'merge' | 'squash'; mergeSha: string; tip: Commit; ci: Run };
}

function passed(run: Run, repo: string, event: string, ref: string, sha: string, required: string[]) {
  if (run?.repo !== repo || run.event !== event || run.ref !== ref || run.sha !== sha ||
      !hasText(run.evidence) || !Array.isArray(run.jobs) || !Array.isArray(required) || !required.length) return false;
  if (new Set(required).size !== required.length) return false;
  for (const name of required) {
    const jobs = run.jobs.filter(job => job?.name === name);
    if (!hasText(name) || jobs.length !== 1 || jobs[0].conclusion !== 'success') return false;
  }
  return true;
}

function samePull(expected: Pull, actual: Pull) {
  return actual?.repo === expected.repo && actual.number === expected.number &&
    actual.base === expected.base && actual.head === expected.head && actual.branch === expected.branch;
}

// 統合直前の入力を保存し、反映後には同じ入力に reflected を追加する。
export function checkIntegration(input: EvidenceInput, evidence: IntegrationEvidence) {
  const result = finish(input);
  const problems = [...result.problems];
  const { fixed, local, previous, expected, current, requiredJobs, ci, reflected } = evidence;
  const reviews = ledgerRecord(input.reviews) ? input.reviews : {};
  if (!list(input.findingDispositions) || !list(previous) || !isDeepStrictEqual(reviews.previous, previous))
    problems.push('所見の引き継ぎ・処置不足');
  if (!digest(fixed.targetId) || input.targetId !== fixed.targetId || !fixed.changes?.length ||
      local?.targetId !== fixed.targetId || !hasText(local.rawRef) ||
      local.rawRef !== reportFields(reviews.local)?.rawRef || !Array.isArray(local.retrieved) ||
      missingReviewPaths(fixed, local.retrieved).length)
    problems.push('固定差分とローカル原本の対応不足');
  const { repo, number, base, head, branch } = expected;
  const edits = ledgerRecord(input.edits) ? input.edits : undefined;
  if (!hasText(repo) || !hasText(branch) || !Number.isSafeInteger(number) || number < 1 ||
      !oid(base) || base !== fixed.base || (edits && edits.base !== base) ||
      !oid(head) || head !== reviews.head || !samePull(expected, current) ||
      current.state !== 'open' || current.mergeable !== true)
    problems.push('統合直前の PR・基準・HEAD 不一致');
  const merge = current?.merge;
  if (!oid(merge?.sha) || !oid(fixed.tree) || merge.tree !== fixed.tree ||
      !isDeepStrictEqual(merge.parents, [base, head]))
    problems.push('PR の統合対象が検証した基準・HEAD・ツリーと不一致');
  if (!passed(ci, repo, 'pull_request', 'refs/pull/' + number + '/merge', merge?.sha, requiredJobs) ||
      !ledgerRecord(reviews.ci) || reviews.ci.evidence !== ci.evidence)
    problems.push('PR の必須 CI 不足');
  const before = [...problems];
  if (reflected !== undefined) {
    const { pull, state, method, mergeSha, tip, ci: push } = reflected;
    const parents = method === 'merge' ? [base, head] : [base];
    if (!samePull(expected, pull) || state !== 'merged' || !oid(mergeSha) || tip?.sha !== mergeSha ||
        (method !== 'merge' && method !== 'squash') || tip.tree !== fixed.tree ||
        !isDeepStrictEqual(tip.parents, parents))
      problems.push('統合後の反映先・親・ツリー不一致');
    if (!passed(push, repo, 'push', 'refs/heads/' + branch, mergeSha, requiredJobs))
      problems.push('反映版の必須 CI 不足');
  }
  return { result, before, problems };
}
