import test from 'node:test';
import assert from 'node:assert/strict';
import { checkIntegration, missingReviewPaths, reviewTarget } from '../scripts/lib/integration-check.mts';
import { newWork } from '../scripts/lib/work.mjs';
import { externalReviews } from './helpers/review-input.mts';
import { fixture } from './helpers/edit-fixture.mts';
import { targetIdentity } from '../scripts/lib/target.mjs';

const targetId = 'd'.repeat(64);
const base = '1'.repeat(40);
const head = '2'.repeat(40);
const tree = '3'.repeat(40);
const repo = 'example/sample';
const localRef = 'local';
const pull = { repo, number: 3, base, head, branch: 'main' };
const merge = { sha: '4'.repeat(40), tree, parents: [base, head] };
const tip = { ...merge, sha: '5'.repeat(40) };
const requiredJobs = ['Windows', 'Ubuntu'];
const jobs = requiredJobs.map(name => ({ name, conclusion: 'success' }));
type Evidence = Parameters<typeof checkIntegration>[1];

function sample() {
  const work = newWork('release', { reviewMode: 'two-source' }, 1);
  const reviews = externalReviews({ workId: work.workId, targetId, head, localRef, cloudRef: 'cloud',
    mappingEvidence: 'fixed', ciEvidence: 'run' });
  const input = { work, targetId, requiredTests: ['suite'],
    tests: [{ name: 'suite', targetId, exit: 0, count: 7, source: 'process' }], reviews, findingDispositions: [] };
  const changes = [{ path: 'a', before: null, after: { mode: '100644', blob: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' } }];
  const retrieved = [{ path: 'a', before: null, after: Buffer.alloc(0) }];
  const evidence: Evidence = {
    fixed: { base, tree, targetId, changes }, previous: [], local: { targetId, rawRef: localRef, retrieved },
    expected: pull, current: { ...pull, state: 'open', mergeable: true, merge }, requiredJobs,
    ci: { repo, event: 'pull_request', ref: 'refs/pull/3/merge', sha: merge.sha, evidence: 'run', jobs }
  };
  return { input, evidence };
}

test('固定対象と取得本文の照合で追加・削除・途中欠落・同じパスの別版を区別', t => {
  const { root, git, put, base } = fixture(t);
  const scope = ['a', 'src'];
  const { targetId } = targetIdentity(root, scope);
  put('src/new', 'new');
  assert.throws(() => reviewTarget(root, base, git('write-tree'), targetIdentity(root, scope).targetId, scope));
  git('rm', 'a');
  git('add', 'src/new');
  const tree = git('write-tree');
  const staged = targetIdentity(root, scope).targetId;
  assert.throws(() => reviewTarget(root, base, tree, targetId, scope));
  const partial = ['src'];
  assert.throws(() => reviewTarget(root, base, tree, targetIdentity(root, partial).targetId, partial));
  const fixed = reviewTarget(root, base, tree, staged, scope);
  const added = { path: 'src/new', before: null, after: Buffer.from('new') };
  const deleted = { path: 'a', before: Buffer.from('base'), after: null };
  assert.deepEqual(missingReviewPaths(fixed, [added, deleted]), []);
  assert.deepEqual(missingReviewPaths(fixed, [deleted]), ['src/new']);
  const truncated = { ...added, after: Buffer.from('nw') };
  assert.deepEqual(missingReviewPaths(fixed, [deleted, truncated]), ['src/new']);
  for (const pair of [[truncated, added], [added, truncated], [truncated, truncated], [added, added]]) {
    assert.throws(() => missingReviewPaths(fixed, [deleted, ...pair]), /unexpected or duplicate path/);
  }
  assert.throws(() => missingReviewPaths(fixed, [{ ...added, path: 'other' }]), /unexpected or duplicate path/);
  put('src/new', 'other');
  git('add', 'src/new');
  const updated = targetIdentity(root, scope).targetId;
  assert.throws(() => reviewTarget(root, base, tree, updated, scope));
  assert.throws(() => reviewTarget(root, base, git('write-tree'), staged, scope));
  git('commit', '-qm', 'earlier');
  const committedId = targetIdentity(root, partial).targetId;
  const committedTree = git('rev-parse', 'HEAD^{tree}');
  const committed = reviewTarget(root, base, committedTree, committedId, partial);
  assert.throws(() => reviewTarget(root, base, git('rev-parse', 'HEAD'), committedId, partial), /invalid target/);
  assert.throws(() => reviewTarget(root, git('rev-parse', base + '^{tree}'), committedTree, committedId, partial),
    /invalid target/);
  assert.deepEqual(committed.changes.map(change => change.path), ['a', 'src/new']);
  assert.deepEqual(missingReviewPaths(committed, [deleted]), ['src/new']);
});

test('範囲外の不変リンクは一覧に含めず、変更・削除は拒否する', t => {
  const { root, git, put } = fixture(t);
  git('config', '--local', 'core.symlinks', 'false');
  put('link', 'a');
  git('update-index', '--add', '--cacheinfo', '120000', git('hash-object', '-w', 'link'), 'link');
  git('commit', '-qm', 'link fixture');
  const base = git('rev-parse', 'HEAD');
  put('a', 'updated');
  git('add', 'a');
  const scope = ['a'];
  const { targetId } = targetIdentity(root, scope);
  const capture = () => reviewTarget(root, base, git('write-tree'), targetId, scope);
  const fixed = capture();
  assert.deepEqual(fixed.changes.map(change => change.path), ['a']);
  assert.deepEqual(missingReviewPaths(fixed, [
    { path: 'a', before: Buffer.from('base'), after: Buffer.from('updated') }
  ]), []);
  put('link', 'src/b');
  git('update-index', '--cacheinfo', '120000', git('hash-object', '-w', 'link'), 'link');
  assert.throws(capture, /unsupported edit/);
  git('rm', '-f', 'link');
  assert.throws(capture, /unsupported edit/);
});

test('最新の統合候補から反映版までを別々に照合する', () => {
  const { input, evidence } = sample();
  assert.deepEqual(checkIntegration(input, evidence).before, []);
  evidence.reflected = { pull, state: 'merged', method: 'merge', mergeSha: tip.sha, tip,
    ci: { repo, event: 'push', ref: 'refs/heads/main', sha: tip.sha, evidence: 'main', jobs } };
  assert.deepEqual(checkIntegration(input, evidence).problems, []);
  evidence.reflected.method = 'squash';
  assert.ok(checkIntegration(input, evidence).problems.length);
  evidence.reflected.tip = { ...tip, parents: [base] };
  assert.deepEqual(checkIntegration(input, evidence).problems, []);
  evidence.reflected.ci.sha = merge.sha;
  const result = checkIntegration(input, evidence);
  assert.deepEqual(result.before, []);
  assert.deepEqual(result.problems, ['反映版の必須 CI 不足']);
});

test('PR と反映版の必須ジョブは名前ごとに一つの成功を照合する', () => {
  const { input, evidence } = sample();
  const push = { repo, event: 'push', ref: 'refs/heads/main', sha: tip.sha, evidence: 'main', jobs };
  evidence.reflected = { pull, state: 'merged', method: 'merge', mergeSha: tip.sha, tip, ci: push };
  const repeated = [requiredJobs[0], requiredJobs[0]];
  const failed = [jobs[0], { ...jobs[1], conclusion: 'failure' }];
  for (const actual of [[jobs[0]], failed, [jobs[0], ...jobs]]) {
    const pr = checkIntegration(input, { ...evidence, ci: { ...evidence.ci, jobs: actual } });
    assert.deepEqual(pr.problems, ['PR の必須 CI 不足']);
    const main = checkIntegration(input, { ...evidence, reflected: {
      ...evidence.reflected, ci: { ...push, jobs: actual }
    } });
    assert.deepEqual(main.before, []);
    assert.deepEqual(main.problems, ['反映版の必須 CI 不足']);
    const duplicate = checkIntegration(input, { ...evidence, requiredJobs: repeated,
      ci: { ...evidence.ci, jobs: actual }, reflected: { ...evidence.reflected, ci: { ...push, jobs: actual } } });
    assert.deepEqual(duplicate.problems, ['PR の必須 CI 不足', '反映版の必須 CI 不足']);
  }
  assert.deepEqual(checkIntegration(input, evidence).problems, []);
});

test('レビュー原本・過去所見・最新 PR と CI のどの欠落でも保留', () => {
  const cases: ((sampleInput: ReturnType<typeof sample>) => void)[] = [
    ({ evidence }) => evidence.local.retrieved = [],
    ({ evidence }) => evidence.local.targetId = 'f'.repeat(64),
    ({ evidence }) => evidence.local.retrieved = [{ path: 'a', before: null, after: Buffer.from('different') }],
    ({ evidence }) => evidence.local.rawRef = 'other',
    ({ input }) => input.reviews.cloud.head = base,
    ({ input }) => Object.assign(input.reviews.local, { readOk: false }),
    ({ evidence }) => evidence.current.base = head,
    ({ evidence }) => evidence.current.merge = { ...merge, tree: base },
    ({ evidence }) => evidence.current.merge = { ...merge, parents: [head, base] },
    ({ evidence }) => evidence.ci.event = 'workflow_dispatch',
    ({ evidence }) => evidence.ci.sha = head,
    ({ evidence }) => evidence.ci.jobs = jobs.slice(1),
    ({ evidence }) => evidence.previous = [{ source: 'cloud-review', workId: 'release', targetId, rawRef: 'old',
      head: base, number: 1, cause: 'prior', severity: 'P2' }]
  ];
  for (const change of cases) {
    const data = sample();
    change(data);
    assert.ok(checkIntegration(data.input, data.evidence).before.length, String(change));
  }
});
