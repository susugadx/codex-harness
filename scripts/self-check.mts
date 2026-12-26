import { isDeepStrictEqual } from 'node:util';
import { spawn } from 'node:child_process';
import { planChecks, executeChecks } from './lib/check-plan.mjs';
import { assembleCheckProof, captureCheckRun, type CheckContext, type CheckReport, type CheckTarget } from './lib/check-proof.mjs';
import { reusableCheckPhases, runCheckPhase, type CheckPhaseRecord } from './lib/check-phase.mjs';
import { publishCheckStatus, type CheckProgress } from './lib/check-status.mjs';
import { sha256 } from './lib/target.mjs';

const commands = new Map([
  ['install', 'npm ci --ignore-scripts'],
  ['types', 'npm run check'],
  ['skills', 'python -X utf8 scripts/check-skills.py'],
  ['test', 'npm test --silent'],
]);

// ローカルでも CI と同じ順序で、前の処理が完了してから次の処理を始める。
export const selfCheckPlan = planChecks([...commands.keys()].map((id, index, ids) => ({
  id, required: true, needs: index ? [ids[index - 1]] : [],
})), ['install', 'types', 'skills', 'test']);

export function selfCommand(id: string) {
  const command = commands.get(id);
  if (!command) throw new Error('未知の検査です');
  return command;
}

// 起動できなかった場合や出力途絶は例外。close だけでは子孫を含む停止を保証しない。
export function runSelfCommand(id: string, cwd: string) {
  const command = selfCommand(id);
  const [file, ...args] = process.platform === 'win32' && command.startsWith('npm ')
    ? ['cmd.exe', '/d', '/c', command] : command.split(' ');
  const child = spawn(file, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise<{ stdout: Buffer; stderr: Buffer; exit: number | null; pid?: number }>((resolve, reject) => {
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout.on('data', chunk => stdout.push(chunk)).on('error', reject);
    child.stderr.on('data', chunk => stderr.push(chunk)).on('error', reject);
    child.on('error', reject).once('close', exit =>
      resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exit, pid: child.pid }));
  });
}

interface Result {
  rawRef: string; stdout: Uint8Array; stderr: Uint8Array; exit: number | null;
  stopped: boolean; artifacts: string;
}

// Node の TAP は階層ごとに番号と計画を持つ。末尾の件数は子を含み、suite は別に数える。
function inspectTap(text: string): CheckReport {
  const footer = /\n1\.\.(\d+)\n# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms \d+(?:\.\d+)?$/.exec(text);
  if (!footer || !text.startsWith('TAP version 13\n')) throw new Error('TAP の途中出力です');
  const [, top, total, suites, passed, failed, cancelled, skipped, todo] = footer.map(Number);
  const counts = [0];
  let parentPending = false, unsuccessful = false;
  let successes = 0, skips = 0, groups = 0;
  let last: { indent: string; skip: boolean } | undefined;
  for (const line of text.slice('TAP version 13\n'.length, footer.index).split('\n')) {
    const suite = /^( *)  type: 'suite'$/.exec(line);
    if (suite) {
      if (!last || last.indent !== suite[1]) throw new Error('suite の結果がありません');
      if (last.skip) skips--;
      else successes--;
      groups++;
      last = undefined;
      continue;
    }
    const row = /^( *)(?:(not )?ok ([1-9]\d*) - (.+)|1\.\.(\d+))$/.exec(line);
    if (!row) {
      if (/^ *(?:not ok\b|ok\b|Bail out!|TAP version |[0-9]+\.\.|# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) \d)/.test(line))
        throw new Error('TAP の結果行が不正です');
      continue;
    }
    const [, indent, failure, number, name, plan] = row;
    const depth = indent.length / 4;
    if (plan !== undefined) {
      if (parentPending || depth === 0 || depth !== counts.length - 1 || counts.pop() !== Number(plan))
        throw new Error('子の件数が一致しません');
      parentPending = true;
      last = undefined;
      continue;
    }
    // 最初の結果が孫以下に現れることもある。子の計画の直後には親の結果を要求する。
    while (!parentPending && depth >= counts.length) counts.push(0);
    if (depth !== counts.length - 1 || Number(number) !== ++counts[depth])
      throw new Error('TAP の番号・階層または結果が不正です');
    parentPending = false;
    unsuccessful ||= !!failure || / # TODO\b/.test(name);
    last = { indent, skip: / # SKIP(?: |$)/.test(name) };
    if (last.skip) skips++;
    else successes++;
  }
  const complete = !parentPending && counts.length === 1 && counts[0] === top && top > 0;
  const accepted = !unsuccessful && groups === suites && skips === skipped && successes === passed &&
    successes + skips === total && failed === 0 && cancelled === 0 && todo === 0;
  return { complete, accepted, total, passed, failed: failed + cancelled + todo, skipped };
}

function inspect(id: string, output: Uint8Array): CheckReport {
  const [stdout, stderr] = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output));
  if (typeof stdout !== 'string' || typeof stderr !== 'string') throw new Error('出力が欠落しています');
  const text = Buffer.from(stdout, 'base64').toString('utf8').replaceAll('\r\n', '\n').trimEnd();
  const count = (passed: number, skipped = 0): CheckReport =>
    ({ complete: true, accepted: true, total: passed + skipped, passed, failed: 0, skipped });
  // 依存導入は後続の前提のみ。npm の表示設定によらず、親が導入物を照合した記録を使う。
  if (id === 'install') return count(1);
  if (id === 'types') {
    const match = /(?:^|\n)型検査 (\d+) 件、生成物の更新 0 件$/.exec(text);
    if (match) return count(Number(match[1]));
  }
  if (id === 'skills') {
    const match = /^Skills (\d+) passed, (\d+) pinned upstream exception; negative control detected; ([1-9]\d*) roles validated$/.exec(text);
    if (match) return count(Number(match[1]), Number(match[2]));
  }
  if (id === 'test') return inspectTap(text);
  throw new Error('検査の完了を確認できません');
}

type Run = Parameters<typeof assembleCheckProof>[2][number];
type Start = CheckPhaseRecord['start'];

// 従来の直接実行でも、親が確認した同じ二つの原本を保存できる。
export function captureSelfCheck(target: CheckTarget, id: string, context: CheckContext, result: Result) {
  const { rawRef, exit, stopped, stdout, stderr } = result;
  if (!(stdout instanceof Uint8Array) || !(stderr instanceof Uint8Array) || result.artifacts !== context.artifacts)
    throw new Error('出力・成果物を確認できません');
  const output = Buffer.from(JSON.stringify([stdout, stderr].map(bytes => Buffer.from(bytes).toString('base64'))));
  const record = captureCheckRun({ target, id, context, rawRef, exit, stopped }, output);
  return { record, output };
}

type Current = ReadonlyMap<string, CheckContext>;

function verify(target: CheckTarget, attempt: string, current: Current, runs: readonly Run[], length: number) {
  const plan = selfCheckPlan.slice(0, length).map(spec => {
    const context = current.get(spec.id);
    const valid = context?.attemptId === attempt && context.definition === sha256(selfCommand(spec.id));
    return { ...spec, current: context, state: valid ? 'passed' : 'unconfirmed' };
  });
  return assembleCheckProof(target, plan, runs, inspect);
}

function collectProof(target: CheckTarget, attempt: string, current: Current, runs: readonly Run[]) {
  const { input, ...report } = verify(target, attempt, current, runs, selfCheckPlan.length);
  return { ...report, input: input && { ...input, tests: input.tests.filter(t => t.name !== 'install'),
    requiredTests: input.requiredTests.filter(id => id !== 'install') } };
}

type Execution = { id: string; generation: string };

// 同じ予約世代の別検査を区別し、原本の到着順に依存せず各検査の最終実行を選ぶ。
function orderProblem(order: readonly Execution[], history: readonly Execution[], current: Current) {
  if (!Array.isArray(order) || order.length !== history.length) return '実行順と原本の件数が一致しません';
  const remaining = new Set(history.map(({ id, generation }) => id + '/' + generation));
  const last = new Map<string, { generation: string; index: number }>();
  for (const [index, item] of order.entries()) {
    if (typeof item?.id !== 'string' || typeof item.generation !== 'string' ||
        !remaining.delete(item.id + '/' + item.generation)) return '実行順に重複または原本との不一致があります';
    last.set(item.id, { generation: item.generation, index });
  }
  let previous = -1;
  for (const { id } of selfCheckPlan) {
    const latest = last.get(id);
    if (!latest || latest.generation !== current.get(id)?.generation) return id + ': 最終実行と現世代が一致しません';
    if (latest.index <= previous) return id + ': 先行工程の再実行後に検査していません';
    previous = latest.index;
  }
}

export function selfCheckProof(target: CheckTarget, attempt: string, current: Current, runs: readonly Run[],
  order: readonly Execution[]) {
  const proof = collectProof(target, attempt, current, runs);
  const problem = orderProblem(order, proof.history, current);
  if (problem) {
    proof.problems.push(problem);
    proof.input = null;
  }
  return proof;
}

type Phase = Parameters<typeof runCheckPhase>;
interface Job {
  target: CheckTarget; options: Phase[0]; directory: string; attempt: string;
  owner: string; runId: string; drive: string; previous: string | null;
  prepare(id: string): Pick<CheckContext, 'inputs' | 'dependencies' | 'environment'> &
    Pick<Phase[2], 'bytes' | 'memoryBytes'>;
  execute(start: Start): Promise<Result & { start: Start }>;
  save: Phase[4]['save'];
  store(run: Run): Promise<Run>;
}

interface Resume {
  fullRecheck: boolean;
  current: Current;
  history: readonly CheckPhaseRecord[];
  runs: readonly Run[];
  unstarted?: readonly string[];
}

export async function runSelfChecks(job: Job, resume?: Resume) {
  const { target, options, directory, attempt, owner, drive } = job;
  const { workId, targetId } = target;
  // 表示は検査全体で一つの実行回。予約と原本は各工程の世代で照合する。
  const run = { workId, attempt, owner, targetId, generation: job.runId };
  let statusMissing = false;
  function publish(progress: CheckProgress) {
    try { publishCheckStatus(directory, run, progress); }
    catch { statusMissing = true; }
  }
  let previous = job.previous;
  const current = new Map<string, CheckContext>();
  const runs = [...(resume?.runs ?? [])];
  const phases = new Map<string, Awaited<ReturnType<typeof runCheckPhase>>['phase']>();
  const reusable = resume && reusableCheckPhases(options, directory, { workId, attempt, targetId },
    selfCheckPlan.flatMap(({ id }) => {
      const context = resume.current.get(id);
      const run = runs.find(r => r.record.id === id && r.record.context.generation === context?.generation);
      return context && run ? [{ ...context, id, targetId, evidence: run.record.evidence }] : [];
    }), resume.history, resume.fullRecheck, resume.unstarted);

  const results = await executeChecks(selfCheckPlan, async spec => {
    const { id, needs } = spec;
    const length = selfCheckPlan.indexOf(spec) + 1;
    const prefix = (...added: Run[]) => verify(target, attempt, current,
      runs.filter(run => current.has(run.record.id)).concat(added), length);
    const { bytes, memoryBytes, inputs, dependencies, environment } = job.prepare(id);
    const saved = resume?.current.get(id);
    if (saved && reusable?.includes(id) && phases.size === 0 && saved.inputs === inputs &&
        saved.dependencies === dependencies && saved.environment === environment) {
      current.set(id, saved);
      if (prefix().input) {
        publish({ phase: id, state: 'passed', reason: 'reused' });
        return { id, state: 'passed' };
      }
      current.delete(id);
    }

    const plan = { workId, attempt, drive, system: 'windows' as const, bytes, memoryBytes };
    const predecessors = needs.map(id => {
      const source = current.get(id);
      if (!source) throw new Error('先行成果物がありません');
      return { id, artifacts: source.artifacts };
    });
    const definition = sha256(selfCommand(id));
    const check = { id, targetId, definition, inputs, dependencies, environment, predecessors };
    const result = await runCheckPhase(options, directory, plan, check, {
      previous, save: job.save,
      async execute(start) {
        const { generation } = start;
        publish({ phase: id, state: 'running' });
        const output = await job.execute(structuredClone(start));
        if (!isDeepStrictEqual(output.start, start)) throw new Error('実行世代が一致しません');
        const { artifacts } = output;
        const context = { attemptId: attempt, generation, definition, inputs, dependencies, environment, artifacts, predecessors };
        const run = captureSelfCheck(target, id, context, output);
        const { evidence } = run.record;
        const savedRun = await job.store({ record: structuredClone(run.record), output: run.output });
        current.set(id, context);
        // 今回の保存分を末尾に加えて照合し、停止の確認と検査の合否を分ける。
        const proof = prefix(savedRun);
        runs.push(savedRun);
        const last = proof.history.at(-1);
        const stopped = last?.id === id && last.generation === generation && last.current &&
          last.evidence === evidence && last.stopVerified;
        const state = proof.input ? 'passed' : 'failed';
        return { start, result: { stopped, state, artifacts, evidence } };
      },
    });
    phases.set(id, result.phase);
    const { phase } = result;
    if (phase.state === 'released') {
      previous = phase.generation;
      publish({ phase: id, state: phase.success ? 'passed' : 'failed' });
    } else if (phase.state === 'held') {
      publish({ phase: id, state: 'held', reason: phase.report.reason ?? 'unknown' });
    } else publish({ phase: id, state: 'unknown' });
    return result;
  });
  // 継承分の順序は予約簿、今回の実行順は executeChecks で確認している。
  const proof = collectProof(target, attempt, current, runs);
  if (results.some(row => row.state !== 'passed')) proof.input = null;
  return { results, phases, current, proof, statusMissing };
}
