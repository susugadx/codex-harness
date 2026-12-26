import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { executeChecks, planChecks, type CheckResult, type CheckSpec } from '../scripts/lib/check-plan.mjs';

const spec = (id: string, needs: readonly string[] = [], required = true): CheckSpec => ({ id, required, needs });
const ids = (rows: readonly { id: string }[]) => rows.map(row => row.id);
const states = (rows: readonly CheckResult[]) => Object.fromEntries(rows.map(row => [row.id, row.state]));
const pass = ({ id }: CheckSpec) => ({ id, state: 'passed' }) as const;

test('依存を先に、独立した検査は定義順に並べ、実行前に計画を確認できる', () => {
  const specs = [spec('e2e', ['build', 'seed']), spec('lint', [], false), spec('build', ['types']),
    spec('seed'), spec('types')];
  const required = ['types', 'build', 'seed', 'e2e'];
  const plan = planChecks(specs, required);
  assert.deepEqual(ids(plan), ['lint', 'seed', 'types', 'build', 'e2e']);
  assert.deepEqual(plan[0], specs[1]);
  assert.deepEqual(planChecks(specs, required.toReversed()), plan);
});

test('必須集合との不一致、重複、解決できない依存、循環を拒否する', () => {
  const cases: [readonly CheckSpec[], readonly string[], RegExp][] = [
    [[spec('unit')], ['unit', 'types'], /必須検査の定義がありません: types/],
    [[spec('unit', [], false)], ['unit'], /区別が一致しません: unit/],
    [[spec('unit'), spec('types')], ['unit'], /区別が一致しません: types/],
    [[spec('unit'), spec('unit')], ['unit'], /検査定義が重複しています: unit/],
    [[spec('unit')], ['unit', 'unit'], /必須検査が重複しています: unit/],
    [[spec('unit', ['build'])], ['unit'], /依存を解決できません: build/],
    [[spec('build'), spec('unit', ['build', 'build'])], ['build', 'unit'], /依存が重複しています: build/],
    [[spec('unit', ['unit'])], ['unit'], /循環しています: unit/],
    [[spec('lint'), spec('a', ['b']), spec('b', ['a'])], ['lint', 'a', 'b'], /循環しています: a, b/],
    [[], [], /必須検査が0件/],
    [[spec('lint', [], false)], [], /必須検査が0件/],
  ];
  for (const [specs, required, message] of cases) assert.throws(() => planChecks(specs, required), message);
});

test('型を通らない定義も拒否し、入力の値をエラーに転載しない', () => {
  const plan = (specs: unknown, required: unknown) =>
    () => Reflect.apply(planChecks, undefined, [specs, required]);
  for (const value of [undefined, {}, [null], [[]], new Array(1), [{ id: 'unit', needs: [] }],
    [{ id: 'unit', required: 'true', needs: [] }], [{ id: 'unit', required: true }],
    [{ id: 'unit', required: true, needs: 'build' }], [{ id: 'unit', required: true, needs: new Array(1) }]])
    assert.throws(plan(value, ['unit']), Error);
  for (const value of [undefined, 'unit', [null], new Array(1)]) assert.throws(plan([spec('unit')], value), Error);
  assert.throws(plan([spec('架空の 値')], ['unit']), (error: Error) => !error.message.includes('架空'));
});

test('依存順に前の完了を待ち、一度ずつ実行する', async () => {
  const log: string[] = [];
  const plan = planChecks([spec('unit', ['build']), spec('build'), spec('lint', [], false)], ['build', 'unit']);
  const results = await executeChecks(plan, async row => {
    log.push(`${row.id}:start`);
    await new Promise(resolve => setImmediate(resolve));
    log.push(`${row.id}:end`);
    return pass(row);
  });
  assert.deepEqual(log, ['build:start', 'build:end', 'unit:start', 'unit:end', 'lint:start', 'lint:end']);
  assert.deepEqual(results, [
    { id: 'build', required: true, state: 'passed', blockedBy: [] },
    { id: 'unit', required: true, state: 'passed', blockedBy: [] },
    { id: 'lint', required: false, state: 'passed', blockedBy: [] },
  ]);
});

test('合格以外の状態を保って下流だけを見送り、独立した検査は続ける', async () => {
  const plan = planChecks([spec('build'), spec('unit', ['build', 'types']), spec('types'), spec('e2e', ['unit']),
    spec('lint', [], false)], ['build', 'unit', 'types', 'e2e']);
  for (const state of ['failed', 'target-unavailable', 'start-failed', 'not-run', 'unconfirmed'] as const) {
    const called: string[] = [];
    const results = await executeChecks(plan, ({ id }) => {
      called.push(id);
      return { id, state: id === 'build' ? state : 'passed' };
    });
    assert.deepEqual(called, ['build', 'types', 'lint']);
    assert.deepEqual(states(results),
      { build: state, types: 'passed', unit: 'not-run', e2e: 'not-run', lint: 'passed' });
    assert.deepEqual(results.map(row => row.blockedBy), [[], [], ['build'], ['unit'], []]);
  }
});

test('正当に対象がない検査は合格と区別し、下流を止めない', async () => {
  const plan = planChecks([spec('migrate'), spec('unit', ['migrate'])], ['migrate', 'unit']);
  const results = await executeChecks(plan, ({ id }) =>
    ({ id, state: id === 'migrate' ? 'not-applicable' : 'passed' }));
  assert.deepEqual(states(results), { migrate: 'not-applicable', unit: 'passed' });
});

test('例外、別の検査の応答、不正な応答を合格にせず、先に得た結果を残す', async () => {
  const plan = planChecks([spec('types'), spec('build'), spec('unit', ['build'])], ['types', 'build', 'unit']);
  const failure = new Error('架空の中断');
  const replies: (() => unknown)[] = [
    () => { throw failure; },
    () => Promise.reject(failure),
    () => undefined,
    () => ({ id: 'types', state: 'passed' }),
    () => ({ state: 'passed' }),
    () => ({ id: 'build', state: 'success' }),
    () => ({ id: 'build', state: ['passed'] }),
  ];
  for (const [index, reply] of replies.entries()) {
    const run = (row: CheckSpec) => row.id === 'build' ? reply() : pass(row);
    const results: readonly CheckResult[] = await Reflect.apply(executeChecks, undefined, [plan, run]);
    assert.deepEqual(states(results), { types: 'passed', build: 'unconfirmed', unit: 'not-run' });
    if (index < 2) assert.equal(results[1].error, failure);
  }
});

test('検証後に間引いた計画や複製した計画は、何も起動せず拒否する', async () => {
  const specs = [spec('types'), spec('unit', ['types'])];
  const plan = planChecks(specs, ['types', 'unit']);
  const forbidden = () => assert.fail('不正な計画で起動した');
  for (const value of [plan.slice(0, 1), structuredClone(plan), specs, []])
    await assert.rejects(executeChecks(value, forbidden), /planChecks が返した計画/);
  await assert.rejects(Reflect.apply(executeChecks, undefined, [plan, undefined]), /実行関数/);
  // 元の定義を後から変えても、確認済みの計画は変わらない。
  specs[1].required = false;
  specs.pop();
  assert.deepEqual(plan, [spec('types'), spec('unit', ['types'])]);
  assert.ok(Object.isFrozen(plan) && plan.every(row => Object.isFrozen(row) && Object.isFrozen(row.needs)));
});

test('中断後は、照合済みの先行結果を返して残りだけを起動できる', async () => {
  const plan = planChecks([spec('build'), spec('unit', ['build']), spec('e2e', ['unit'])], ['build', 'unit', 'e2e']);
  const saved = new Map<string, ReturnType<typeof pass>>();
  const started: string[] = [];
  const attempt = (limit: number) => executeChecks(plan, row => {
    const previous = saved.get(row.id);
    if (previous) return previous;
    if (started.length >= limit) return { id: row.id, state: 'not-run' };
    started.push(row.id);
    const outcome = pass(row);
    saved.set(row.id, outcome);
    return outcome;
  });
  assert.deepEqual(states(await attempt(1)), { build: 'passed', unit: 'not-run', e2e: 'not-run' });
  assert.deepEqual(states(await attempt(3)), { build: 'passed', unit: 'passed', e2e: 'passed' });
  assert.deepEqual(started, ['build', 'unit', 'e2e']);
});

// 架空案件の検査定義。引数と環境差だけを案件が持ち、計画と実行は共通の入口を使う。
type Target = 'local' | 'ci';
interface ProjectCheck extends CheckSpec { args: (target: Target) => readonly string[] | null }
const script = (exit: number) => ['-e', `process.exitCode = ${exit}`];

function runProject(checks: readonly ProjectCheck[], required: readonly string[], target: Target) {
  const definitions = new Map(checks.map(check => [check.id, check]));
  return executeChecks(planChecks(checks, required), ({ id }) => {
    const args = definitions.get(id)?.args(target);
    if (args === undefined) return { id, state: 'start-failed' };
    if (args === null) return { id, state: 'not-applicable' };
    const result = spawnSync(process.execPath, args, { windowsHide: true });
    if (result.error) return { id, state: 'start-failed' };
    return { id, state: result.status === 0 ? 'passed' : 'failed' };
  });
}

test('異なる技術構成と環境でも同じ入口を使い、追加した検査が計画・実行・結果に揃う', async () => {
  const web: ProjectCheck[] = [
    { ...spec('browser', ['bundle']), args: target => target === 'ci' ? script(0) : null },
    { ...spec('bundle'), args: () => script(0) },
  ];
  const service: ProjectCheck[] = [
    { ...spec('compile'), args: () => script(0) },
    { ...spec('race', ['compile']), args: () => script(3) },
  ];
  const local = await runProject(web, ['bundle', 'browser'], 'local');
  const ci = await runProject(web, ['bundle', 'browser'], 'ci');
  assert.deepEqual(ids(local), ids(ci));
  assert.deepEqual(states(local), { bundle: 'passed', browser: 'not-applicable' });
  assert.deepEqual(states(ci), { bundle: 'passed', browser: 'passed' });
  assert.deepEqual(states(await runProject(service, ['compile', 'race'], 'ci')), { compile: 'passed', race: 'failed' });

  const added = [...web, { ...spec('links', ['bundle']), args: () => script(0) }];
  assert.throws(() => planChecks(added, ['bundle', 'browser']), /区別が一致しません: links/);
  assert.deepEqual(states(await runProject(added, ['bundle', 'browser', 'links'], 'ci')),
    { bundle: 'passed', browser: 'passed', links: 'passed' });
});
