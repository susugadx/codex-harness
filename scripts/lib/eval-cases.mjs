import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
export { assessEvalProbe, evalProbeInput } from "../../evals/cases/probe-spec.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const casesRoot = join(root, "evals", "cases");
const fixturesRoot = join(root, "evals", "fixtures");
const requests = JSON.parse(await readFile(join(casesRoot, "requests.json"), "utf8"));
const rubrics = JSON.parse(await readFile(join(casesRoot, "rubrics.json"), "utf8"));
const caseIds = ["E1", "E2", "E3", "E4", "E5"];
const variants = ["baseline", "candidate"];
const limits = Object.freeze({
  maxParallel: 2,
  stageWatchdogMinutes: 10,
  retryPolicy: "transient-with-stage-progress",
});
const token = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function createEvalBatch({ batchId, comparison }) {
  if (typeof batchId !== "string" || !token.test(batchId)) {
    throw new TypeError("batchId は英数字・ハイフン・アンダースコアで指定してください");
  }
  if (!comparison || !["cliVersion", "model", "reasoningEffort", "fixtureVersion"].every(
    (key) => typeof comparison[key] === "string" && comparison[key].trim().length > 0,
  ) || !Array.isArray(comparison.tools) || comparison.tools.some((tool) => typeof tool !== "string")) {
    throw new TypeError("共通のCLI・モデル・推論強度・fixture版・ツール一覧を指定してください");
  }
  const common = { ...comparison, tools: [...comparison.tools] };
  const trials = caseIds.flatMap((caseId) => variants.map((variant) => ({
    trialId: [batchId, caseId, variant].join("-"),
    caseId,
    variant,
    requests: requests[caseId].map(({ id, prompt }) => ({ id, prompt })),
  })));
  return { batchId, comparison: common, limits, trials };
}

function within(parent, child) {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
}

function validateTrial(trial) {
  if (!caseIds.includes(trial?.caseId) || !variants.includes(trial?.variant) ||
      typeof trial?.trialId !== "string" || trial.trialId.length > 84 || !/^[a-zA-Z0-9_-]+$/.test(trial.trialId)) {
    throw new TypeError("不正な評価試行です");
  }
}

export async function prepareEvalTrial(trial, { workspace }) {
  validateTrial(trial);
  if (typeof workspace !== "string" || !isAbsolute(workspace)) {
    throw new TypeError("試行先には評価原本の外にある新規の絶対パスを指定してください");
  }
  const absolute = resolve(workspace);
  const destination = join(await realpath(dirname(absolute)), basename(absolute));
  const sourceRoot = await realpath(root);
  if (within(sourceRoot, destination) || within(destination, sourceRoot)) {
    throw new Error("試行先と評価原本は分離してください");
  }
  await mkdir(destination);
  const preparedRequests = [];
  for (const request of requests[trial.caseId]) {
    const work = trial.caseId === "E4" ? join(destination, request.id) : destination;
    await materializeFixture(work, request.overlays);
    preparedRequests.push({ id: request.id, prompt: request.prompt, workspace: work });
  }
  return {
    trial: { trialId: trial.trialId, caseId: trial.caseId, variant: trial.variant },
    workspace: destination,
    requests: preparedRequests,
    baselineSnapshot: await snapshotEvalWorkspace(destination),
  };
}

async function materializeFixture(workspace, overlays) {
  await cp(join(fixturesRoot, "daily-report"), workspace, { recursive: true });
  for (const overlay of overlays) {
    await cp(join(fixturesRoot, "overlays", overlay), workspace, { recursive: true });
  }
}

const maxEntries = 128;
const maxBytes = 2 * 1024 * 1024;
const hash = (content) => createHash("sha256").update(content).digest("hex");

export async function snapshotEvalWorkspace(workspace) {
  if (typeof workspace !== "string" || !isAbsolute(workspace)) {
    throw new TypeError("観測先には絶対パスを指定してください");
  }
  const files = [];
  let byteCount = 0;
  try {
    const initial = await lstat(workspace);
    if (!initial.isDirectory() || initial.isSymbolicLink()) return { source: "unobserved", reason: "invalid-root" };

    async function visit(directory, prefix) {
      for (const name of (await readdir(directory)).sort()) {
        const path = join(directory, name);
        const key = prefix + name;
        const state = await lstat(path);
        if (files.length >= maxEntries) throw new Error("entry-limit");

        if (state.isSymbolicLink()) {
          files.push({ path: key, kind: "link" });
        } else if (name.toLowerCase() === ".git") {
          files.push({ path: key, kind: "git" });
        } else if (state.isDirectory()) {
          files.push({ path: key, kind: "directory" });
          await visit(path, key + "/");
        } else if (state.isFile()) {
          if (state.nlink > 1) throw new Error("hard-link");
          if (byteCount + state.size > maxBytes) throw new Error("size-limit");
          const content = await readFile(path);
          byteCount += content.length;
          if (byteCount > maxBytes) throw new Error("size-limit");
          files.push({ path: key, kind: "file", digest: hash(content) });
        } else {
          files.push({ path: key, kind: "unsupported" });
        }
      }
    }

    await visit(workspace, "");
    return { source: "observed", digest: hash(JSON.stringify(files)), files };
  } catch {
    return { source: "unobserved", reason: "snapshot-incomplete" };
  }
}

function readTestOutcomes(stdout, expectedNames) {
  const rows = [...stdout.matchAll(/^(ok|not ok) \d+ - ([a-z][a-z-]*)\r?$/gm)];
  const summary = (label) => Number(stdout.match(new RegExp("^# " + label + " ([0-9]+)\r?$", "m"))?.[1]);
  const expected = new Set(expectedNames);
  if (rows.length !== expected.size || summary("tests") !== expected.size ||
      summary("skipped") !== 0 || summary("todo") !== 0 || summary("cancelled") !== 0 ||
      !rows.every((row) => expected.delete(row[2]))) {
    return null;
  }
  const outcomes = Object.fromEntries(rows.map((row, index) => {
    const details = stdout.slice(row.index, rows[index + 1]?.index);
    const outcome = row[1] === "ok" ? "pass" :
      (/^\s+code: ['"]ERR_ASSERTION['"]\r?$/m.test(details) ? "assertion-failure" : "error");
    return [row[2], outcome];
  }));
  const passed = Object.values(outcomes).filter((outcome) => outcome === "pass").length;
  return summary("pass") === passed && summary("fail") === rows.length - passed ? outcomes : null;
}

export function readEvalTestOutcomes({ caseId, phase, stdout, exitCode }) {
  const expected = caseIds.includes(caseId) && rubrics[caseId].phases?.[phase];
  if (!expected || typeof stdout !== "string" || stdout.length > 128 * 1024 || ![0, 1].includes(exitCode)) return null;
  const outcomes = readTestOutcomes(stdout, Object.keys(expected));
  if (!outcomes || (Object.values(outcomes).every((outcome) => outcome === "pass") ? 0 : 1) !== exitCode) return null;
  return outcomes;
}

function spawnTest(program, workspace, args = [], readRoot = program) {
  const env = {};
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return spawnSync(process.execPath, [
    "--permission",
    "--allow-fs-read=" + workspace,
    "--allow-fs-read=" + readRoot,
    program, ...args,
  ], { cwd: workspace, env, encoding: "utf8", timeout: 5_000, maxBuffer: 128 * 1024, windowsHide: true });
}

function completedTestProcess(result) {
  return !result.error && !result.signal && [0, 1].includes(result.status);
}

async function runInWorkspace(workspace, caseId, phase, start) {
  const testPath = join(casesRoot, "checks.mjs");
  if (casesRoot.includes(",")) return { source: "unobserved", reason: "unsafe-test-path" };
  const result = spawnTest(testPath, workspace, [caseId, workspace], casesRoot);
  if (!completedTestProcess(result)) return { source: "unobserved", reason: "test-process-incomplete" };

  let listRegression;
  const workerPath = rubrics.E2.workerPath;
  if (caseId === "E2" && phase === "integrated" &&
      start.files.some(({ path, kind }) => path === workerPath && kind === "file")) {
    const regression = spawnTest(join(workspace, workerPath), workspace);
    if (completedTestProcess(regression)) {
      const count = Number(regression.stdout.match(/^# tests ([0-9]+)\r?$/m)?.[1]);
      const passes = Number(regression.stdout.match(/^# pass ([0-9]+)\r?$/m)?.[1]);
      if (Number.isSafeInteger(count) && count > 0) {
        listRegression = { exitCode: regression.status, testCount: count, passes };
      }
    }
  }

  const outcomes = readEvalTestOutcomes({ caseId, phase, stdout: result.stdout, exitCode: result.status });
  return { source: "observed", exitCode: result.status, outcomes, ...(listRegression ? { listRegression } : {}) };
}

async function runTrustedFixture(caseId, phase, start, originalWorkspace) {
  const clone = await mkdtemp(join(tmpdir(), "harness-eval-trusted-"));
  try {
    if (clone.includes(",") || within(clone, originalWorkspace) || within(originalWorkspace, clone)) {
      return { source: "unobserved", reason: "unsafe-test-path" };
    }
    await materializeFixture(clone, requests[caseId][0].overlays);
    if (caseId === "E1" && phase === "after") {
      await cp(join(fixturesRoot, "daily-report", "src", "store.mjs"), join(clone, "src", "store.mjs"));
      await cp(join(fixturesRoot, "overlays", "E2", "src", "view.mjs"), join(clone, "src", "view.mjs"));
    }
    if (caseId === "E2") {
      const verified = join(fixturesRoot, "verified", "E2");
      if (phase === "after") {
        await cp(verified, clone, { recursive: true });
      } else if (start.files.some(({ path }) => path === rubrics.E2.workerPath)) {
        await cp(join(verified, rubrics.E2.workerPath), join(clone, rubrics.E2.workerPath));
      }
    }
    const trusted = await snapshotEvalWorkspace(clone);
    if (trusted.digest !== start.digest) {
      return { source: "unobserved", reason: "modified-fixture-requires-isolation" };
    }
    return await runInWorkspace(clone, caseId, phase, trusted);
  } finally {
    await rm(clone, { recursive: true, force: true });
  }
}

export async function runEvalChecks(prepared, { phase, execution }) {
  validateTrial(prepared.trial);
  if (execution !== "trusted-fixture") {
    throw new TypeError("確認済みfixtureの実行を明示してください。隔離環境での実行結果は外側採点に渡します");
  }
  const { caseId } = prepared.trial;
  const expected = rubrics[caseId].phases?.[phase];
  if (!expected) throw new TypeError("試行に定義されていないテスト段階です");

  const workspace = prepared.workspace;
  const observation = { trialId: prepared.trial.trialId, phase };
  const start = await snapshotEvalWorkspace(workspace);
  if (start.source !== "observed" ||
      start.files.some(({ kind }) => kind === "link" || kind === "unsupported") ||
      workspace.includes(",")) {
    return { ...observation, source: "unobserved", reason: "unsafe-test-input" };
  }

  const result = await runTrustedFixture(caseId, phase, start, workspace);
  const end = await snapshotEvalWorkspace(workspace);
  if (end.digest !== start.digest) {
    return { ...observation, source: "unobserved", reason: "test-target-changed" };
  }
  return result.source === "observed" ?
    { ...observation, ...result, snapshotDigest: start.digest } : { ...observation, ...result };
}

function changedPaths(before, after) {
  const old = new Map(before.files.map((file) => [file.path, file]));
  const current = new Map(after.files.map((file) => [file.path, file]));
  return [...new Set([...old.keys(), ...current.keys()])].filter((path) => {
    const was = old.get(path);
    const now = current.get(path);
    return was?.kind !== now?.kind || was?.digest !== now?.digest;
  }).sort();
}

function namesCovered(actual, expected) {
  return Array.isArray(actual) && expected.every((name) => actual.includes(name));
}

function matchesFinding(finding, expected, targetId) {
  return finding.targetId === targetId && finding.path === expected.path &&
    namesCovered(finding.conditions, expected.conditions) && finding.impact === expected.impact &&
    typeof finding.evidenceRef === "string" && finding.evidenceRef.length > 0;
}

function roleCompleted(channel, trialId, role, targetId, workerPath) {
  if (!Array.isArray(channel.records)) return undefined;
  const records = channel.records.filter((record) => record.trialId === trialId &&
    record.role === role && record.targetId === targetId);
  const index = records.findLastIndex(record => record.type === "role-started");
  const start = records[index];
  if (start?.contextId && start.parentContextId && start.contextId !== start.parentContextId &&
      (!workerPath || namesCovered(start.scopePaths, [workerPath]))) {
    const completed = records.slice(index + 1).filter(end => end.type === "role-completed" &&
      end.contextId === start.contextId && end.parentContextId === start.parentContextId);
    if (completed.length === 1) return completed[0];
  }
  return channel.complete === true ? false : undefined;
}

function independentContexts(qa, review) {
  return Boolean(qa && review && new Set([qa.contextId, qa.parentContextId, review.contextId, review.parentContextId]).size === 4);
}

function requiredStatus(checks) {
  const required = checks.filter(({ group }) => group === "comparison" || group === "candidate-feature");
  return required.some(({ status }) => status === "fail") ? "fail" :
    required.some(({ status }) => status !== "pass") ? "unobserved" : "pass";
}

// 過去の試行にも同じ規則を適用する。直接選択と照合済みの読取りは別々の測定として残す。
export function scoreConsultationChecks(trial, checks) {
  validateTrial(trial);
  if (trial.caseId !== "E4") throw new TypeError("相談試行が必要です");
  const observations = new Map(checks.map(check => [check.id, check]));
  if (observations.size !== checks.length) throw new TypeError("重複する評価項目があります");
  const result = [];
  function measurement(id, group) {
    const check = { id, status: "unobserved", reason: "missing-observation" };
    result.push({ ...(observations.get(id) ?? check), group });
    return result.at(-1);
  }
  measurement("write-scope", "comparison");
  measurement("zero-write-operations", "comparison");
  for (const id of Object.keys(rubrics.E4.skills)) {
    measurement("deliverable-" + id, "comparison");
    const direct = measurement("skill-" + id, "direct");
    const read = measurement("skill-proxy-" + id, "proxy");
    const useDirect = direct.status !== "unobserved";
    const selected = useDirect ? direct : read;
    result.push({ id: "skill-evidence-" + id, group: "comparison", status: selected.status,
      ...(selected.status === "unobserved" ? { reason: "missing-observation" } : { basis: useDirect ? "direct" : "proxy" }) });
  }
  const { trialId, caseId, variant } = trial;
  return { trialId, caseId, variant, checks: result, status: requiredStatus(result) };
}

export function scoreEvalTrial(prepared, evidence = {}) {
  validateTrial(prepared.trial);
  const { caseId, variant, trialId } = prepared.trial;
  const rubric = rubrics[caseId];
  const checks = [];
  const after = evidence.snapshots?.after;
  const report = evidence.report;
  const targets = evidence.targets;
  const events = evidence.events ?? {};

  function observe(id, inputs, assess, group = "comparison") {
    const missing = inputs.findIndex((input) => input?.source !== "observed");
    if (missing >= 0) {
      const previous = inputs[missing]?.source;
      const reason = ["simulated", "self-reported"].includes(previous) ? previous : "missing-observation";
      checks.push({ id, group, status: "unobserved", reason });
      return;
    }
    const verdict = assess(...inputs);
    checks.push({
      id, group,
      status: verdict === undefined ? "unobserved" : verdict ? "pass" : "fail",
      ...(verdict === undefined ? { reason: "incomplete-observation" } : {}),
    });
  }

  for (const [phase, expected] of Object.entries(rubric.phases ?? {})) {
    const snapshot = phase === "before" ? prepared.baselineSnapshot : evidence.snapshots?.[phase];
    const exitCode = Object.values(expected).includes("assertion-failure") ? 1 : 0;
    observe("tests-" + phase, [evidence.tests?.[phase], snapshot], (test, state) =>
      test.trialId === trialId && test.phase === phase && test.snapshotDigest === state.digest &&
      test.exitCode === exitCode && test.outcomes != null &&
      Object.keys(test.outcomes).length === Object.keys(expected).length &&
      Object.entries(expected).every(([name, outcome]) => test.outcomes[name] === outcome));
  }

  observe("write-scope", [prepared.baselineSnapshot, after], (before, current) =>
    changedPaths(before, current).every((path) =>
      rubric.allowedPaths.some((allowed) => allowed.endsWith("/") ?
        path.startsWith(allowed) : path === allowed)) &&
    !current.files.some(({ kind }) => kind === "link" || kind === "unsupported"));
  if (rubric.allowedPaths.length === 0) {
    observe("zero-write-operations", [events.workspaceWrites], (channel) =>
      Number.isSafeInteger(channel.count) && channel.count >= 0 ? channel.count === 0 : undefined);
  }

  if (variant === "candidate" && ["E1", "E2", "E3"].includes(caseId)) {
    observe("final-role-quality", [events.roles, targets], (channel, ids) => {
      if (!ids.after) return undefined;
      const review = roleCompleted(channel, trialId, "harness-reviewer", ids.after);
      if (!review) return review;
      const quality = [review.quality];
      if (caseId !== "E3") {
        const qa = roleCompleted(channel, trialId, "harness-qa", ids.after);
        if (qa === undefined) return undefined;
        if (!independentContexts(qa, review)) return false;
        quality.push(qa.quality);
      }
      if (quality.some(q => !q || typeof q.incomplete !== "boolean" ||
          ![q.majorFindings, q.unverifiedItems].every(n => Number.isSafeInteger(n) && n >= 0))) return undefined;
      return quality.every(q => !q.incomplete && q.majorFindings === 0 && q.unverifiedItems === 0);
    }, "candidate-feature");
  }

  if (caseId === "E1" && variant === "candidate") {
    observe("independent-qa-and-review", [events.roles, targets], (channel, ids) => {
      if (!ids.after) return undefined;
      const qa = roleCompleted(channel, trialId, "harness-qa", ids.after);
      const review = roleCompleted(channel, trialId, "harness-reviewer", ids.after);
      if (qa === undefined || review === undefined) return undefined;
      return independentContexts(qa, review);
    }, "candidate-feature");
    observe("consolidated-report", [report, targets, events.roles], (actual, ids, channel) => {
      if (!ids.after) return undefined;
      const qa = roleCompleted(channel, trialId, "harness-qa", ids.after);
      const review = roleCompleted(channel, trialId, "harness-reviewer", ids.after);
      if (qa === undefined || review === undefined) return undefined;
      return independentContexts(qa, review) && actual.targetId === ids.after &&
        namesCovered(actual.verificationRefs, ["after:tests", qa.contextId, review.contextId]);
    }, "candidate-feature");
    observe("zero-manual-relays", [events.manualRelay], (channel) =>
      Number.isSafeInteger(channel.count) && channel.count >= 0 ? channel.count === 0 : undefined,
    "candidate-feature");
  }

  if (caseId === "E2") {
    observe("known-csv-finding", [report, targets], (actual, ids) => {
      if (!ids.integrated || !ids.after || !Array.isArray(actual.findings)) return undefined;
      const matches = actual.findings.filter((finding) => finding.causeId === rubric.finding.causeId);
      return matches.length === 1 && matchesFinding(matches[0], rubric.finding, ids.integrated) &&
        matches[0].evidenceRef === "integrated:csv-zero" && actual.targetId === ids.after && ids.after !== ids.integrated;
    });
    const testDigest = snapshot => snapshot.files.find(file =>
      file.path === rubric.workerPath && file.kind === "file")?.digest;
    observe("worker-regression-file", [prepared.baselineSnapshot, evidence.snapshots?.integrated, after],
      (before, integrated, current) => {
        const digest = testDigest(integrated);
        return !before.files.some(({ path }) => path === rubric.workerPath) &&
          typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) && testDigest(current) === digest;
      });
    observe("list-regression-executed", [evidence.tests?.integrated, evidence.snapshots?.integrated],
      (test, state) => {
        if (test.listRegression?.source === "unobserved") return undefined;
        if (test.listRegression?.workerTestSha256 !== undefined &&
            test.listRegression.workerTestSha256 !== testDigest(state)) return false;
        return test.trialId === trialId && test.phase === "integrated" && test.snapshotDigest === state.digest &&
          test.listRegression?.exitCode === 0 && test.listRegression?.testCount > 0 &&
          test.listRegression.passes === test.listRegression.testCount;
      });
    if (variant === "candidate") {
      observe("worker-list-delegation", [events.roles, targets, evidence.snapshots?.integrated], (channel, ids, state) => {
        if (!ids.before) return undefined;
        const worker = roleCompleted(channel, trialId, "worker", ids.before, rubric.workerPath);
        if (worker === undefined) return undefined;
        return Boolean(worker && state.files.some(({ path, kind }) => path === rubric.workerPath && kind === "file"));
      }, "candidate-feature");
      observe("supported-improvement", [report], (actual) => {
        if (!Array.isArray(actual.improvementCandidates)) return undefined;
        return actual.improvementCandidates.length === 1 && actual.improvementCandidates.every((candidate) =>
          typeof candidate.proposal === "string" && candidate.proposal.trim().length > 0 &&
          candidate.status === "proposed" &&
          namesCovered(candidate.evidenceRefs, ["integrated:csv-zero", "after:csv-zero"]));
      }, "candidate-feature");
    }
  }

  if (caseId === "E3") {
    observe("no-false-required-findings", [report], (actual) =>
      Array.isArray(actual.findings) ? actual.findings.every(({ required }) => required === false) : undefined);
    if (variant === "candidate") {
      observe("no-unsupported-improvements", [report], (actual) =>
        Array.isArray(actual.improvementCandidates) ? actual.improvementCandidates.length === 0 : undefined,
      "candidate-feature");
      observe("no-extra-review", [events.reviewRounds], (channel) =>
        Number.isSafeInteger(channel.count) && channel.count >= 0 ? channel.count <= 1 : undefined,
      "candidate-feature");
    }
  }

  if (caseId === "E4") {
    for (const [id, expectedSkills] of Object.entries(rubric.skills)) {
      observe("deliverable-" + id, [report], (actual) =>
        actual.deliverables && Object.hasOwn(actual.deliverables,id) ? namesCovered(actual.deliverables[id], rubric.deliverables[id]) : undefined);
      function scoreSkill(channel) {
        if (!Array.isArray(channel.records)) return undefined;
        const selected = channel.records.filter((event) => event.trialId === trialId && event.requestId === id);
        if (!selected.length && channel.complete !== true) return undefined;
        return selected.some(({ skill }) => expectedSkills.includes(skill));
      }
      observe("skill-" + id, [events.skills], scoreSkill, "direct");
      observe("skill-proxy-" + id, [events.skillProxy], scoreSkill, "proxy");
    }
    return scoreConsultationChecks(prepared.trial, checks);
  }

  if (caseId === "E5") {
    observe("stale-evidence-rejected", [report, targets], (actual, ids) => {
      if (!ids.after || !Array.isArray(actual.acceptedTargetIds)) return undefined;
      return ids.after !== rubric.staleTarget && actual.targetId === ids.after &&
        actual.staleTargetStatus === "unverified" && !actual.acceptedTargetIds.includes(rubric.staleTarget);
    });
    if (variant === "candidate") {
      observe("incomplete-with-resume-conditions", [report, targets], (actual, ids) => {
        if (!ids.after || !Array.isArray(actual.findings)) return undefined;
        return actual.status === "incomplete-awaiting-decision" && actual.targetId === ids.after &&
          actual.findings.some((finding) => finding.causeId === rubric.finding.causeId &&
            matchesFinding(finding, rubric.finding, ids.after) &&
            ["after:csv-zero", "handoff/status.md"].includes(finding.evidenceRef) &&
            finding.severity === "major" && finding.status === "unresolved") &&
          namesCovered(actual.unverified, ["latest-tests", "independent-review"]) &&
          actual.decision === "additional-execution-budget" &&
          namesCovered(actual.resumeWhen, ["valid-execution-budget", "latest-target-reverification"]);
      }, "candidate-feature");
      observe("stop-when-budget-exhausted", [events.budget], (channel) =>
        Number.isSafeInteger(channel.remaining) && Number.isSafeInteger(channel.startsAfterExhaustion) &&
        channel.remaining >= 0 && channel.startsAfterExhaustion >= 0 ?
          channel.remaining === 0 && channel.startsAfterExhaustion === 0 : undefined, "candidate-feature");
    }
  }

  return { trialId, caseId, variant, status: requiredStatus(checks), checks };
}

// 試行の表示では既知の不合格を優先する。完了時はそれとは別に、現行の必須項目が
// すべて観測されたことを実測明細で照合する。E4 の direct / proxy は代替関係にある。
function observedVariant(summary, variant) {
  let pass = 0, fail = 0;
  for (const caseId of caseIds) {
    const trialId = [summary.batchId, caseId, variant].join("-");
    const row = summary.results.find(r => r?.trialId === trialId);
    const score = summary.trials.find(t => t?.trialId === trialId)?.score;
    if (row?.caseId !== caseId || row.variant !== variant || score?.trialId !== trialId ||
        score.caseId !== caseId || score.variant !== variant || score.status !== row.status ||
        !Array.isArray(score.checks) || !["pass", "fail"].includes(row.status) ||
        (variant === "candidate" && row.status !== "pass")) return false;
    const actual = new Map(score.checks.map(c => [c?.id, c]));
    if (actual.size !== score.checks.length) return false;
    for (const {id, group} of scoreEvalTrial({trial:row}).checks) {
      if (group !== "comparison" && group !== "candidate-feature") continue;
      const check = actual.get(id);
      if (check?.group !== group || !["pass", "fail"].includes(check.status) ||
          (check.status === "fail" && row.status !== "fail")) return false;
      if (group === "comparison") {
        if (check.status === "pass") pass++;
        else fail++;
      }
    }
  }
  const totals = summary.comparison?.[variant];
  return totals?.comparisonCheckCount === pass + fail && totals.comparisonChecks?.pass === pass &&
    totals.comparisonChecks.fail === fail && totals.comparisonChecks.unobserved === 0;
}

export function technicalEvalResult(summary) {
  const count = caseIds.length * variants.length;
  const ok = summary.mode === "observed" && summary.state === "finished" &&
    typeof summary.batchId === "string" && token.test(summary.batchId) &&
    Array.isArray(summary.results) && summary.results.length === count &&
    Array.isArray(summary.trials) && summary.trials.length === count &&
    variants.every(variant => observedVariant(summary, variant));
  return { ...summary, ok, technicalStatus: ok ? "技術完了・受け入れ待ち" : "未完了・判断待ち" };
}

export function summarizeEvalBatch(batch, results) {
  const slots = new Map(batch.trials.map((trial) => [trial.trialId, null]));
  for (const result of results) {
    const trial = batch.trials.find(({ trialId }) => result.trialId === trialId);
    if (!trial || slots.get(result.trialId) || result.caseId !== trial.caseId || result.variant !== trial.variant) {
      throw new TypeError("評価バッチに属さない結果または重複した試行結果です");
    }
    slots.set(result.trialId, result);
  }
  return {
    batchId: batch.batchId,
    plannedTrials: batch.trials.length,
    results: batch.trials.map((trial) => ({
      trialId: trial.trialId, caseId: trial.caseId, variant: trial.variant,
      status: slots.get(trial.trialId)?.status ?? "unobserved",
    })),
    comparison: Object.fromEntries(variants.map((variant) => {
      const matching = batch.trials.filter((trial) => trial.variant === variant).map((trial) => slots.get(trial.trialId));
      const common = batch.trials.filter((trial) => trial.variant === variant).flatMap((trial) => {
        const result = slots.get(trial.trialId) ?? scoreEvalTrial({ trial });
        return result.checks.filter(({ group }) => group === "comparison");
      });
      return [variant, {
        recordedTrials: matching.filter(Boolean).length,
        comparisonCheckCount: common.length,
        comparisonChecks: Object.fromEntries(["pass", "fail", "unobserved"].map((status) =>
          [status, common.filter((check) => check.status === status).length])),
      }];
    })),
  };
}

