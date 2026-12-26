import assert from 'node:assert/strict';
import test from 'node:test';
import { assembleCheckProof, captureCheckRun, mapCheckTarget, type CheckContext, type CheckReport,
  type CheckTarget, type ProofCheck } from '../scripts/lib/check-proof.mts';
import { sha256 } from '../scripts/lib/target.mjs';
import { finish, newWork, reviewModeOf } from '../scripts/lib/work.mjs';
import { externalReviews } from './helpers/review-input.mts';

const target = { workId: 'job', start: 1, targetId: sha256('index'), changes: sha256('diff'), bytes: sha256('files'),
  base: '1'.repeat(40), head: '2'.repeat(40), tree: '3'.repeat(40) };
const final = { ...target, targetId: sha256('after'), head: '4'.repeat(40), parents: [target.head],
  clean: true, headIndependent: true };
const pr = { base: target.base, head: final.head };

function check(id: string, needs: string[] = []) {
  const current: CheckContext = { generation: sha256('phase'), attemptId: 'run', definition: sha256(id),
    inputs: sha256('inputs'), dependencies: sha256('dependencies'), environment: sha256('environment'),
    artifacts: sha256(id + '-out'), predecessors: needs.map(id => ({ id, artifacts: sha256(id + '-out') })) };
  return { id, current, required: true, needs, state: 'passed' };
}

const build = check('build'), suite = check('suite', ['build']);
const plan = [build, suite];
const pass = { complete: true, accepted: true, total: 3, passed: 2, failed: 0, skipped: 1 };
function run(spec: typeof build, report: Partial<CheckReport> = {},
  changes: Partial<Parameters<typeof captureCheckRun>[0]> = {}) {
  const output = Buffer.from(JSON.stringify({ ...pass, ...report }));
  const record = captureCheckRun({ target, id: spec.id, context: spec.current, rawRef: spec.id,
    stopped: true, exit: 0, ...changes }, output);
  return { record, output };
}

const inspect = (_id: string, output: Uint8Array): CheckReport => JSON.parse(Buffer.from(output).toString('utf8'));
type Runs = Parameters<typeof assembleCheckProof>[2];
function collect(runs: Runs, checks: readonly ProofCheck[] = plan) {
  return assembleCheckProof(target, checks, runs, inspect);
}

test('同じ工程の別検査を区別し、保存と再集約を経て検査時の対象で finish まで通す', () => {
  const runs = plan.map(spec => run(spec));
  const saved = runs.map(({ record, output }) => ({ record: JSON.parse(JSON.stringify(record)), output }));
  const proof = collect(saved.toReversed());
  assert.deepEqual(proof.input, collect(runs).input);
  assert.deepEqual(proof.problems, []);
  assert.ok(proof.input);
  assert.deepEqual(proof.input.requiredTests, ['build', 'suite']);
  assert.deepEqual(proof.input.tests.map(t => [t.name, t.count]), [['build', 2], ['suite', 2]]);
  const mapping = mapCheckTarget(target, final, pr);
  assert.equal(mapping.targetId, target.targetId);
  const reviews = externalReviews({ workId: target.workId, ...mapping, localRef: 'local', cloudRef: 'cloud',
    mappingEvidence: mapping.evidence, ciEvidence: 'ci' });
  const work = newWork(target.workId, { reviewMode: 'two-source' }, target.start);
  const input = { work, ...proof.input, reviews, findingDispositions: [] };
  assert.equal(finish(input).status, '技術完了・受け入れ待ち');
  assert.equal(finish({ ...input, tests: proof.input.tests.slice(1) }).status, '未完了・判断待ち');
});

test('旧台帳から解決した4経路の開始時刻を保存・再集約とコミット照合で維持する', () => {
  const { reviewMode: _, ...legacy } = newWork(target.workId, { reviewMode: 'four-source' }, -1);
  const reviewMode = reviewModeOf(legacy);
  assert.equal(reviewMode, 'four-source');
  for (const start of [legacy.start, 0]) {
    const fixed: CheckTarget = { ...target, reviewMode, start };
    const { record, output } = run(build, {}, { target: fixed });
    const saved = JSON.parse(JSON.stringify(record));
    const proof = assembleCheckProof(fixed, [build], [{ record: saved, output }], inspect);
    assert.ok(proof.input);
    assert.deepEqual(proof, assembleCheckProof(fixed, [build], [{ record, output }], inspect));
    assert.equal(mapCheckTarget(fixed, { ...final, reviewMode, start }, pr).targetId, fixed.targetId);
  }
  for (const mode of [{}, { reviewMode: 'two-source' }] as const) {
    const fixed = { ...target, ...mode, start: -1 };
    assert.throws(() => assembleCheckProof(fixed, [build], [], inspect), /固定対象/);
    assert.throws(() => mapCheckTarget(fixed, { ...final, ...mode, start: -1 }, pr), /固定対象/);
  }
});

test('方式省略と明示の2経路は原本を変えずに照合し、4経路との混在を拒否する', () => {
  const omitted = { ...target, start: 0 };
  const two = { ...omitted, reviewMode: 'two-source' } as const;
  const four = { ...omitted, reviewMode: 'four-source' } as const;
  const after = { ...final, start: 0 };
  const old = run(build, {}, { target: omitted });
  const explicit = run(build, {}, { target: two });
  assert.notEqual(old.record.evidence, explicit.record.evidence);
  assert.ok(assembleCheckProof(two, [build], [old], inspect).input);
  assert.ok(assembleCheckProof(omitted, [build], [explicit], inspect).input);
  assert.ok(mapCheckTarget(two, after, pr));
  assert.ok(mapCheckTarget(omitted, { ...after, reviewMode: two.reviewMode }, pr));
  assert.ok(!Object.hasOwn(old.record.target, 'reviewMode'));
  const changed = { ...old, record: { ...old.record, target: two } };
  assert.equal(assembleCheckProof(two, [build], [changed], inspect).input, null);
  for (const fixed of [omitted, two]) {
    const other = run(build, {}, { target: four });
    assert.equal(assembleCheckProof(fixed, [build], [other], inspect).input, null);
    assert.throws(() => mapCheckTarget(fixed, { ...after, reviewMode: four.reviewMode }, pr), /対応/);
  }
  assert.throws(() => mapCheckTarget(four, after, pr), /対応/);
});

test('不明な方式を2経路や4経路として扱わない', () => {
  for (const reviewMode of ['unknown', null, undefined]) {
    const invalid = { ...target, reviewMode };
    assert.throws(() => Reflect.apply(assembleCheckProof, undefined, [invalid, plan, [], inspect]), /固定対象/);
    assert.throws(() => Reflect.apply(mapCheckTarget, undefined, [target, { ...final, reviewMode }, pr]), /固定対象/);
  }
});

test('別の仕事・版・基準や入力条件から一部だけ混入しても照合に失敗する', () => {
  for (const [key, original] of Object.entries(target)) {
    const other = { ...target, [key]: typeof original === 'string' ? 'a'.repeat(original.length) : 2 };
    const proof = collect([run(build), run(suite, {}, { target: other })]);
    assert.equal(proof.input, null, key);
    assert.ok(proof.problems.includes('suite: 固定対象が不一致'), key);
  }
  for (const key of ['generation', 'attemptId', 'definition', 'inputs', 'dependencies', 'environment', 'artifacts']) {
    const context = { ...suite.current, [key]: sha256('changed') };
    assert.equal(collect([run(build), run(suite, {}, { context })]).input, null, key);
  }
  const changed = { ...build, current: { ...build.current, artifacts: sha256('new') } };
  assert.deepEqual(collect([run(changed), run(suite)], [changed, suite]).problems, ['suite: 先行成果物が不一致']);
});

test('終了値0でも、原本なし・破損・途中出力・件数不一致・停止不明は拒否する', () => {
  const { record, output } = run(build);
  const bad = [
    { record }, { record, output: output.subarray(1) }, { record: { ...record, rawRef: 'other' }, output },
    run(build, { complete: false }), run(build, { total: 2 }), run(build, { passed: 0, skipped: 3 }),
    run(build, { failed: 1, passed: 1 }), run(build, { accepted: false }), run(build, {}, { stopped: false }),
    run(build, { passed: 3, skipped: -1, total: 2 }), run(build, { passed: 1.5, skipped: 1.5 }),
  ];
  for (const first of bad) {
    const proof = collect([first, run(suite)]);
    assert.equal(proof.input, null);
    assert.ok(proof.problems.some(p => p.startsWith('build: ')));
    assert.ok(proof.problems.includes('suite: 依存先が未確認'));
  }
  const proof = assembleCheckProof(target, plan, [run(build), run(suite)], () => { throw new Error('private'); });
  assert.equal(proof.input, null);
  assert.doesNotMatch(JSON.stringify(proof), /private/);
});

test('失敗・再試行を別々に残し、旧成功、重複、未実行で補完しない', () => {
  const old = { ...build.current, generation: sha256('old') };
  const previous = run(build, {}, { context: old, rawRef: 'old' });
  const failed = run(build, {}, { exit: 1 });
  const proof = collect([run(suite), run(build), run(build, {}, { context: old, rawRef: 'old', exit: 1 })]);
  assert.ok(proof.input);
  assert.deepEqual(proof.history.map(h => [h.current, h.exit]), [[true, 0], [true, 0], [false, 1]]);
  assert.equal(proof.input.tests.length, 2);
  for (const runs of [[previous], [failed, previous], [previous, failed], [run(build), run(build)],
    [run(build), failed], [run(build, {}, { rawRef: suite.id })]]) {
    assert.equal(collect([...runs, run(suite)]).input, null);
  }
  for (const state of ['failed', 'not-run', 'unconfirmed', 'start-failed', 'target-unavailable', 'not-applicable']) {
    assert.equal(collect([run(build), run(suite)], [build, { ...suite, state }]).input, null);
  }
});

test('対象外の根拠を照合したものだけ除き、必須の実行ゼロは正規の成功にしない', () => {
  const absent = { id: 'web', required: true, needs: [], state: 'not-applicable', notApplicable: sha256('no-web') };
  assert.deepEqual(collect([run(build)], [build, absent]).input?.requiredTests, ['build']);
  assert.equal(collect([run(build)], [build, { ...absent, notApplicable: undefined }]).input, null);
  assert.equal(collect([], [absent]).input, null);
  const optional = { ...suite, required: false, state: 'failed' };
  assert.ok(collect([run(build), run(suite, {}, { exit: 1 })], [build, optional]).input);
  assert.equal(collect([run(suite)], [{ ...build, required: false, state: 'not-run' }, suite]).input, null);
});

test('旧世代・任意検査・適用外の停止未確認は、現世代の必須検査が成功しても残る', () => {
  const optional = { ...suite, required: false, state: 'failed' };
  const absent = { ...suite, current: undefined, state: 'not-applicable', notApplicable: sha256('absent') };
  const old = { ...suite.current, generation: sha256('old') };
  for (const { checks, context, others } of [
    { checks: plan, context: old, others: [run(build), run(suite)] },
    { checks: [build, optional], context: suite.current, others: [run(build)] },
    { checks: [build, absent], context: old, others: [run(build)] },
  ]) {
    const process = { context, rawRef: 'earlier', exit: 1 };
    const stopped = run(suite, { complete: false }, process);
    const pending = run(suite, { complete: false }, { ...process, stopped: false });
    assert.ok(collect([stopped, ...others], checks).input);
    const { record, output } = stopped;
    for (const invalid of [pending, { record }, { record, output: output.subarray(1) },
      { record: { ...pending.record, stopped: true }, output }, { record: { ...record, evidence: '' }, output }]) {
      for (const runs of [[invalid, ...others], [...others, invalid]]) {
        const proof = collect(runs, checks);
        assert.equal(proof.input, null);
        assert.ok(proof.problems.some(p => p.startsWith('suite: ')));
      }
    }
  }
});

test('任意でも実行の可能性があれば停止の記録を要求し、明示的な未起動と区別する', () => {
  const optional = { ...suite, required: false, current: undefined };
  for (const state of ['failed', 'passed', 'unconfirmed', 'unknown', 'not-applicable']) {
    assert.equal(collect([run(build)], [build, { ...optional, state }]).input, null, state);
  }
  for (const state of ['not-run', 'start-failed', 'target-unavailable']) {
    assert.ok(collect([run(build)], [build, { ...optional, state }]).input, state);
    assert.equal(collect([run(build)], [build, { ...optional, state, current: suite.current }]).input, null, state);
  }
  const unresolved = { ...optional, state: 'unconfirmed', current: suite.current };
  assert.ok(collect([run(build), run(suite, { accepted: false })], [build, unresolved]).input);
  assert.equal(collect([run(build)], [build, unresolved]).input, null);
});

test('計画の重複・順序・依存の空きと、原本の識別情報不足を拒否する', () => {
  for (const checks of [[build, build], [suite, build], [{ ...build, needs: new Array<string>(1) }]]) {
    assert.throws(() => collect([], checks), /計画/);
  }
  assert.throws(() => collect([run(build, {}, { rawRef: '' })]), /識別/);
});

test('commit 後は親とツリー・実バイト・PR の版を照合し、HEAD 依存なら最終版で取り直す', () => {
  for (const change of [{ clean: false }, { headIndependent: false }, { parents: [target.head, target.base] },
    { parents: [target.base] }, { targetId: target.targetId }, { bytes: sha256('edited') },
    { changes: sha256('different') }, { tree: target.head }]) {
    assert.throws(() => mapCheckTarget(target, { ...final, ...change }, pr), /対応/);
  }
  assert.throws(() => mapCheckTarget(target, final, { ...pr, base: target.head }), /対応/);
  assert.throws(() => mapCheckTarget(target, final, { ...pr, head: target.head }), /対応/);
  const current = { ...final, headIndependent: false };
  assert.equal(mapCheckTarget(current, current, pr).targetId, current.targetId);
  assert.throws(() => mapCheckTarget(current, { ...current, targetId: target.targetId }, pr), /対応/);
});
