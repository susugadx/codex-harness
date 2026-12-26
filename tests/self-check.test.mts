import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { captureSelfCheck, runSelfChecks, selfCheckPlan, selfCheckProof, selfCommand } from '../scripts/self-check.mts';
import { readCheckStatus } from '../scripts/lib/check-status.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { GiB, setup } from './helpers/space.mts';

test('計画を案件規約、実際の CI の順序、npm の検査範囲と照合する', () => {
  const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const rules = read('AGENTS.md');
  const workflow = read('.github/workflows/harness-checks.yml');
  const commands = selfCheckPlan.map(({ id }) => selfCommand(id));
  const steps = [...workflow.matchAll(/^ +\- run: (.+)$/gm)].map(match => match[1]);
  assert.deepEqual(steps.filter(step => commands.includes(step)), commands);
  for (const command of commands) assert.ok(rules.includes('`' + command + '`'));
  const { scripts } = JSON.parse(read('package.json'));
  assert.equal(scripts.check, 'node scripts/check-types.mts');
  assert.equal(scripts.test, 'node --test --test-reporter=tap "tests/*.test.mts"');
  assert.throws(() => selfCommand('other'));
});

const tap = [
  'TAP version 13', 'ok 1 - sample', 'ok 2 - another # SKIP',
  '1..2', '# tests 2', '# suites 0', '# pass 1', '# fail 0', '# cancelled 0',
  '# skipped 1', '# todo 0', '# duration_ms 14.03', '',
].join('\r\n');
const sample = new Map([
  ['install', 'added 3 packages in 1s'],
  ['types', '> check\n> node scripts/check-types.mts\n\n型検査 17 件、生成物の更新 0 件\n'],
  ['skills', 'Skills 30 passed, 1 pinned upstream exception; negative control detected; 5 roles validated\n'],
  ['test', tap],
]);

type Job = Parameters<typeof runSelfChecks>[0];
type Run = Parameters<Job['store']>[0];
type Phase = Parameters<Job['save']>[0];
type Execution = { id: string; generation: string };
function fixture(t: TestContext, pending = false) {
  const runId = 'one';
  const { job, volume, options } = setup(t);
  const task = job('Sample');
  if (pending) writeFileSync(join(task.dir, 'check-status.pending'), '{', { flag: 'wx' });
  options.measure = () => ({ volume, freeBytes: 60 * GiB, memory: {
    availableBytes: 8 * GiB, committedBytes: 8 * GiB, commitLimitBytes: 16 * GiB,
    pageFileBytes: 4 * GiB, pageFileUsedBytes: GiB,
  } });
  const target = { workId: task.key.workId, start: 1, targetId: sha256('target'),
    base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40), changes: sha256('changes'), bytes: sha256('bytes') };
  const phases = new Map<string, Phase>();
  const runs: Run[] = [];
  const order: Execution[] = [];
  const invoked: string[] = [];
  const parent: Job = {
    target, options, directory: task.dir, owner: 'lead', runId, attempt: task.key.attempt, drive: 'C', previous: null,
    prepare: () => ({ bytes: GiB, memoryBytes: GiB, inputs: target.bytes,
      dependencies: sha256('lock'), environment: sha256('tools') }),
    save(phase) {
      phases.set(phase.start.generation, structuredClone(phase));
      return true;
    },
    async execute(start) {
      const { id, generation } = start;
      order.push({ id, generation });
      invoked.push(id);
      assert.equal(task.status().reservations.at(-1)?.generation, generation);
      assert.deepEqual(phases.get(generation), { start });
      const status = readCheckStatus(task.dir, { ...task.key, owner: 'lead', generation: runId, targetId: target.targetId });
      if (pending) assert.equal(status.status, 'updating');
      else assert.ok(status.status === 'observed' && status.last.state === 'running' && status.last.phase === id);
      return { start, rawRef: generation, stdout: Buffer.from(sample.get(id) ?? ''), stderr: Buffer.alloc(0),
        exit: 0, stopped: true, artifacts: sha256(id) };
    },
    async store(run) {
      runs.push(structuredClone(run));
      return structuredClone(run);
    },
  };
  return { parent, target, task, phases, runs, invoked, order };
}

function replaceOutput(target: Job['target'], attempt: string,
  current: Parameters<typeof selfCheckProof>[2], runs: Run[], order: Execution[]) {
  return (id: string, stdout: string, exit = 0, fixed = target) => {
    const context = current.get(id);
    assert.ok(context);
    const run = captureSelfCheck(fixed, id, context, { rawRef: context.generation, stdout: Buffer.from(stdout),
      stderr: Buffer.alloc(0), stopped: true, artifacts: context.artifacts, exit });
    const entries = runs.with(runs.findIndex(r => r.record.id === id), run);
    return selfCheckProof(target, attempt, current, entries, order).input;
  };
}

test('原本から三検査を再集約する。依存導入は前提のみ、欠落・別版・不一致・途中出力を通さない', async t => {
  const { parent, target, task, runs, order } = fixture(t);
  const { proof, current } = await runSelfChecks(parent);
  assert.deepEqual(proof.problems, []);
  assert.deepEqual(proof.input?.tests.map(row => [row.name, row.count]), [['types', 17], ['skills', 30], ['test', 1]]);
  assert.deepEqual(proof.input?.requiredTests, ['types', 'skills', 'test']);
  assert.equal(task.status().reservations.filter(row => row.active).length, 0);
  const collect = (entries: Run[]) => selfCheckProof(target, parent.attempt, current, entries, order).input;
  assert.deepEqual(collect(runs.toReversed()), proof.input);
  assert.equal(collect(runs.slice(1)), null);
  assert.equal(collect([...runs, runs[0]]), null);
  assert.equal(collect(runs.with(1, { record: runs[1].record })), null);
  const changed = replaceOutput(target, parent.attempt, current, runs, order);
  assert.equal(changed('types', '型検査 17 件、生成物の更新 1 件'), null);
  assert.equal(changed('skills', 'Skills 30 passed'), null);
  assert.equal(changed('test', tap, 0, { ...target, tree: 'd'.repeat(40) }), null);
});

test('直接集約では先行検査をやり直すと同じ成果物でも後続を取り直す', async t => {
  const { parent, target, runs, order } = fixture(t);
  const { current, proof } = await runSelfChecks(parent);
  const collect = (sequence = order) =>
    selfCheckProof(target, parent.attempt, current, runs.toReversed(), sequence);
  const repeat = (id: string, generation: string, exit = 0) => {
    const initial = current.get(id);
    assert.ok(initial);
    const context = { ...initial, generation };
    order.push({ id, generation });
    current.set(id, context);
    runs.push(captureSelfCheck(target, id, context, {
      rawRef: id + runs.length, stdout: Buffer.from(sample.get(id) ?? ''), stderr: Buffer.alloc(0),
      exit, stopped: true, artifacts: context.artifacts,
    }));
  };
  assert.ok(proof.input);
  assert.deepEqual(collect().input, proof.input);
  const shared = sha256('shared');
  repeat('types', shared);
  assert.equal(collect().input, null);
  repeat('skills', shared);
  assert.equal(collect().input, null);
  repeat('test', shared);
  assert.deepEqual(collect().input, proof.input);
  const prior = current.get('test');
  assert.ok(prior);
  repeat('test', sha256('failed'), 1);
  current.set('test', prior);
  assert.equal(collect().input, null);
  repeat('test', sha256('retried'));
  const final = collect();
  assert.deepEqual(final.input, proof.input);
  assert.equal(final.history.filter(row => row.exit === 1).length, 1);
  assert.equal(collect(order.slice(1)).input, null);
  assert.equal(collect([...order, order[0]]).input, null);
  assert.equal(collect(order.with(0, order[1])).input, null);
  assert.equal(collect(order.with(0, { id: 'install', generation: sha256('other') })).input, null);
  assert.equal(collect(order.toReversed()).input, null);
  assert.equal(collect([]).input, null);
  const missingPrior = runs.toSpliced(1, 1);
  assert.equal(selfCheckProof(target, parent.attempt, current, missingPrior, order).input, null);
  assert.equal(collect(order.toSpliced(1, 1)).input, null);
});

test('Node TAP を親子ごとの番号と計画、成功・スキップ・suite の実数から照合する', async t => {
  const { parent, target, runs, order } = fixture(t);
  const { current } = await runSelfChecks(parent);
  const changed = replaceOutput(target, parent.attempt, current, runs, order);
  const check = (stdout: string, exit = 0) => changed('test', stdout, exit);
  const nested = tap.replace('ok 1 - sample', '    ok 1 - child\r\n    1..1\r\nok 1 - sample')
    .replace('# tests 2', '# tests 3').replace('# pass 1', '# pass 2');
  assert.equal(check(nested)?.tests.at(-1)?.count, 2);
  const tree = [
    'TAP version 13',
    '        ok 1 - deep \\# SKIP',
    '        1..1',
    '    ok 1 - first',
    '    ok 2 - another # SKIP reason',
    '    1..2',
    'ok 1 - parent',
    '    ok 1 - grouped',
    '    1..1',
    'ok 2 - group',
    '  ---', "  type: 'suite'", '  ...',
    '1..2', '# tests 5', '# suites 1', '# pass 4', '# fail 0', '# cancelled 0',
    '# skipped 1', '# todo 0', '# duration_ms 12.3',
  ].join('\n');
  assert.equal(check(tree)?.tests.at(-1)?.count, 4);
  for (const [reason, broken] of [
    ['宣言だけ増やした', tree.replace('# tests 5', '# tests 6').replace('# pass 4', '# pass 5')],
    ['成功とスキップの逆転', tree.replace('# pass 4', '# pass 1').replace('# skipped 1', '# skipped 4')],
    ['親の番号重複', tree.replace('ok 2 - group', 'ok 1 - group')],
    ['親の結果欠落', tree.replace('ok 1 - parent\n', '')],
    ['子の番号重複', tree.replace('ok 2 - another', 'ok 1 - another')],
    ['子の番号欠落', tree.replace('ok 2 - another', 'ok 3 - another')],
    ['子の結果欠落', tree.replace('    ok 1 - first\n', '')],
    ['子の計画欠落', tree.replace('    1..2\n', '')],
    ['子の計画不一致', tree.replace('    1..2\n', '    1..3\n')],
    ['子の計画重複', tree.replace('    1..2\n', '    1..2\n    1..2\n')],
    ['子の失敗', tree.replace('ok 1 - first', 'not ok 1 - first')],
    ['suite の件数不一致', tree.replace('# suites 1', '# suites 0')],
    ['途中終了', tree.replace('ok 1 - parent', 'Bail out!')],
    ['中断', tree.replace('# cancelled 0', '# cancelled 1')],
  ]) assert.equal(check(broken), null, reason);
  assert.equal(check(tap.replace('ok 1 - sample', 'not ok 1 - sample')), null);
  assert.equal(check(tap + tap), null);
  assert.equal(check(tap, 1), null);
  assert.equal(check(tap.replace('# tests 2', '# tests 3')), null);
  assert.equal(check(tap.replace('ok 1 - sample', '')), null);
  assert.equal(check(tap.slice(0, tap.indexOf('# duration'))), null);
});

test('先行失敗で後続を止め、同じ対象の再開では照合済み成功分を継承し、全再検証では全工程を取り直す', async t => {
  const { parent, task, phases, runs, invoked } = fixture(t);
  const first = await runSelfChecks({ ...parent, async execute(start) {
    const run = await parent.execute(start);
    return start.id === 'skills' ? { ...run, exit: 1 } : run;
  } });
  assert.equal(first.proof.input, null);
  assert.deepEqual(first.results.map(row => row.state), ['passed', 'passed', 'failed', 'not-run']);
  assert.equal(first.phases.get('skills')?.state, 'released');
  assert.equal(task.status().reservations.at(-1)?.active, false);
  const resume = (current: typeof first.current, fullRecheck: boolean) => {
    parent.previous = task.status().reservations.at(-1)?.generation ?? null;
    invoked.length = 0;
    return runSelfChecks(parent, { current, fullRecheck, history: [...phases.values()], runs });
  };
  const second = await resume(first.current, false);
  assert.ok(second.proof.input);
  assert.deepEqual(invoked, ['skills', 'test']);
  assert.equal(second.proof.history.filter(row => row.exit === 1).length, 1);
  const prepare = parent.prepare;
  parent.prepare = id => id === 'skills' ? { ...prepare(id), environment: sha256('changed') } : prepare(id);
  const changed = await resume(second.current, false);
  assert.ok(changed.proof.input);
  assert.deepEqual(invoked, ['skills', 'test']);
  const third = await resume(changed.current, true);
  assert.ok(third.proof.input);
  assert.deepEqual(invoked, ['install', 'types', 'skills', 'test']);
});

test('停止確認済みの検査不合格は予約を解放し、後続を実行しない', async t => {
  const { parent, task, invoked } = fixture(t);
  const result = await runSelfChecks({ ...parent, async execute(start) {
    const run = await parent.execute(start);
    return start.id === 'types' ? { ...run, stdout: Buffer.from('型検査 17 件、生成物の更新 1 件') } : run;
  } });
  assert.deepEqual(invoked, ['install', 'types']);
  assert.equal(result.results[1].state, 'failed');
  assert.equal(result.proof.input, null);
  assert.equal(result.proof.history.at(-1)?.stopVerified, true);
  assert.equal(result.phases.get('types')?.state, 'released');
  assert.equal(task.status().reservations.at(-1)?.active, false);
});

test('別世代の応答や保存した原本から停止を確認できない場合は予約を解放しない', async t => {
  for (const fault of ['generation', 'evidence', 'missing', 'truncated', 'record', 'saved-generation',
    'invalid-record', 'not-stopped', 'store-error']) {
    await t.test(fault, async child => {
      const { parent, task, invoked, phases } = fixture(child);
      const result = await runSelfChecks({
        ...parent,
        async execute(start) {
          const run = await parent.execute(start);
          if (fault === 'generation') run.start.generation = sha256('other');
          if (fault === 'not-stopped') run.stopped = false;
          return run;
        },
        async store(run) {
          if (fault === 'store-error') throw new Error('保存中断');
          const copy = await parent.store(run);
          if (fault === 'evidence') copy.record.evidence = sha256('other');
          if (fault === 'missing') delete copy.output;
          if (fault === 'truncated') copy.output = copy.output?.slice(0, -1);
          if (fault === 'record') copy.record.exit = 1;
          if (fault === 'saved-generation') copy.record.context.generation = sha256('other');
          if (fault === 'invalid-record') copy.record.rawRef = '';
          return copy;
        },
      });
      assert.equal(result.proof.input, null);
      assert.deepEqual(invoked, ['install']);
      const latest = task.status().reservations.at(-1);
      assert.ok(latest?.active);
      assert.equal(result.results[0].state, 'unconfirmed');
      assert.equal(phases.get(latest.generation)?.result, undefined);
    });
  }
});

test('表示の欠測は実行・結果保存・解放から切り離す', async t => {
  const { parent, task } = fixture(t, true);
  const result = await runSelfChecks(parent);
  assert.ok(result.statusMissing);
  assert.ok(result.proof.input);
  assert.equal(task.status().reservations.some(row => row.active), false);
});
