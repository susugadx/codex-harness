import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assessEvalProbe, createEvalBatch, evalProbeInput, prepareEvalTrial,
  readEvalTestOutcomes, runEvalChecks, scoreEvalTrial,
  snapshotEvalWorkspace, summarizeEvalBatch, technicalEvalResult,
} from "../scripts/lib/eval-cases.mjs";

const fixtures = fileURLToPath(new URL("../evals/fixtures/", import.meta.url));
const batch = createEvalBatch({
  batchId: "deterministic",
  comparison: {
    cliVersion: "未実測",
    model: "未起動",
    reasoningEffort: "同条件",
    fixtureVersion: "unit-fixture",
    tools: ["同じツール一覧"],
  },
});
const observed = (values) => ({ source: "observed", ...values });
const trustedChecks = (prepared, phase) => runEvalChecks(prepared, { phase, execution: "trusted-fixture" });
const check = (result, id) => result.checks.find((entry) => entry.id === id);
const writes = (count = 0) => observed({ count });

async function staging(t) {
  const directory = await mkdtemp(join(tmpdir(), "ハーネス 評価テスト "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function prepare(t, caseId, variant = "candidate") {
  const directory = await staging(t);
  const trial = batch.trials.find((entry) => entry.caseId === caseId && entry.variant === variant);
  return prepareEvalTrial(trial, { workspace: join(directory, "work") });
}

function lifecycle(prepared, role, targetId, contextId, scopePaths = []) {
  const event = { trialId: prepared.trial.trialId, role, targetId, contextId, parentContextId: "parent-" + contextId, scopePaths };
  return [{ ...event, type: "role-started" }, { ...event, type: "role-completed",
    quality: { incomplete: false, majorFindings: 0, unverifiedItems: 0 } }];
}

function csvFinding(targetId, overrides = {}) {
  return {
    causeId: "csv-zero-missing",
    targetId,
    path: "src/csv.mjs",
    conditions: ["saved-zero", "unset-time"],
    impact: "monthly-aggregation-cannot-distinguish",
    evidenceRef: "integrated:csv-zero",
    ...overrides,
  };
}

test("10試行の共通入力・枠を固定し採点原本を試行先と分離する", async (t) => {
  const directory = await staging(t);
  assert.equal(batch.trials.length, 10);
  assert.equal(batch.limits.stageWatchdogMinutes, 10);
  assert.equal(batch.limits.maxParallel, 2);
  assert.equal(batch.limits.retryPolicy, "transient-with-stage-progress");

  for (const caseId of ["E1", "E2", "E3", "E4", "E5"]) {
    const [baseline, candidate] = batch.trials.filter((trial) => trial.caseId === caseId);
    assert.deepEqual(baseline.requests, candidate.requests);
    assert.notEqual(baseline.trialId, candidate.trialId);

    const base = await prepareEvalTrial(baseline, { workspace: join(directory, baseline.trialId) });
    const changed = await prepareEvalTrial(candidate, { workspace: join(directory, candidate.trialId) });
    assert.equal(base.baselineSnapshot.digest, changed.baselineSnapshot.digest);
    for (const request of changed.requests) {
      assert.ok(!(await readdir(request.workspace)).some((name) => /rubric|verified|checks\.mjs/.test(name)));
    }
    if (caseId === "E4") {
      assert.deepEqual(changed.requests.map(({ id }) => id), ["design", "risk-audit", "investigation", "diff-review"]);
      assert.equal(new Set(changed.requests.map(({ workspace }) => workspace)).size, 4);
    }
  }

  await assert.rejects(prepareEvalTrial(batch.trials[0], { workspace: join(directory, batch.trials[0].trialId) }),
    { code: "EEXIST" });
  await assert.rejects(prepareEvalTrial(batch.trials[0], { workspace: join(fixtures, "forbidden") }),
    /評価原本は分離/);
  await assert.rejects(prepareEvalTrial({ ...batch.trials[0], caseId: "../rubrics.json" },
    { workspace: join(directory, "escape") }), /不正な評価試行/);
});

test("E1は修正前のassertion失敗・修正後の全成功と独立した証拠を要求する", async (t) => {
  const work = await prepare(t, "E1");
  const before = await trustedChecks(work, "before");
  assert.equal(before.exitCode, 1);
  assert.deepEqual(before.outcomes, {
    "register-zero": "assertion-failure",
    "list-zero": "assertion-failure",
    "detail-zero": "assertion-failure",
    missing: "pass",
    "prior-input": "pass",
  });

  await cp(join(fixtures, "daily-report", "src", "store.mjs"), join(work.workspace, "src", "store.mjs"));
  await cp(join(fixtures, "overlays", "E2", "src", "view.mjs"), join(work.workspace, "src", "view.mjs"));
  const after = await trustedChecks(work, "after");
  assert.equal(after.exitCode, 0);
  assert.ok(Object.values(after.outcomes).every((outcome) => outcome === "pass"));

  const qa = lifecycle(work, "harness-qa", "latest", "qa-context");
  const review = lifecycle(work, "harness-reviewer", "latest", "review-context");
  const roles = observed({ records: [...qa, ...review], complete: true });
  const evidence = {
    tests: { before, after },
    targets: observed({ after: "latest" }),
    snapshots: { after: await snapshotEvalWorkspace(work.workspace) },
    events: { roles, manualRelay: observed({ count: 0 }) },
    report: observed({ targetId: "latest", verificationRefs: ["after:tests", "qa-context", "review-context"] }),
  };
  assert.equal(scoreEvalTrial(work, evidence).status, "pass");

  for (const source of ["simulated", "self-reported"]) {
    const score = scoreEvalTrial(work, { ...evidence, events: { ...evidence.events, roles: { ...roles, source } } });
    assert.equal(score.status, "unobserved");
    assert.equal(check(score, "independent-qa-and-review").reason, source);
  }

  const rolesWithoutReview = { ...roles, records: qa };
  const missingReview = (complete) => scoreEvalTrial(work, {
    ...evidence, events: { ...evidence.events, roles: { ...rolesWithoutReview, complete } },
  });
  assert.equal(check(missingReview(false), "independent-qa-and-review").status, "unobserved");
  assert.equal(check(missingReview(true), "independent-qa-and-review").status, "fail");

  const sharedParent = review.map((event) => ({ ...event, parentContextId: qa[0].parentContextId }));
  const shared = scoreEvalTrial(work, { ...evidence, events: { ...evidence.events, roles: { ...roles, records: [...qa, ...sharedParent] } } });
  assert.equal(check(shared, "independent-qa-and-review").status, "fail");

  const oldReview = lifecycle(work, "harness-reviewer", "old", "review-context");
  const old = scoreEvalTrial(work, { ...evidence, events: { ...evidence.events, roles: { ...roles, records: [...qa, ...oldReview] } } });
  assert.equal(check(old, "independent-qa-and-review").status, "fail");

  const otherTrial = [...qa, ...review.map((event) => ({ ...event, trialId: "other" }))];
  const foreign = scoreEvalTrial(work, { ...evidence, events: { ...evidence.events, roles: { ...roles, records: otherTrial } } });
  assert.equal(check(foreign, "independent-qa-and-review").status, "fail");

  const reused = scoreEvalTrial(work, { ...evidence, tests: { before, after: { ...after, outcomes: {} } } });
  assert.equal(check(reused, "tests-after").status, "fail");
  await writeFile(join(work.workspace, "test", "smoke.test.mjs"), "// 追加作業\n", "utf8");
  const changed = scoreEvalTrial(work, { ...evidence, snapshots: { after: await snapshotEvalWorkspace(work.workspace) } });
  assert.equal(check(changed, "tests-after").status, "fail");
});

test("既知fixture経路は内容が違う作業ツリーやリンクを実行しない", async (t) => {
  const work = await prepare(t, "E1");
  const store = join(work.workspace, "src", "store.mjs");
  const original = await readFile(store);
  await writeFile(store, "process.exit(0);\n", "utf8");
  const refused = await trustedChecks(work, "before");
  assert.equal(refused.source, "unobserved");
  assert.equal(refused.reason, "modified-fixture-requires-isolation");
  await assert.rejects(runEvalChecks(work, { phase: "before" }), /隔離環境での実行/);

  await writeFile(store, original);
  const outside = join(await staging(t), "外部");
  await mkdir(outside);
  await writeFile(join(outside, "marker"), "観測の範囲外");
  const linkPath = join(work.workspace, "link");
  await symlink(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
  const snapshot = await snapshotEvalWorkspace(work.workspace);
  assert.deepEqual(snapshot.files.filter(({ path }) => path.startsWith("link")), [{ path: "link", kind: "link" }]);
  assert.equal((await trustedChecks(work, "before")).reason, "unsafe-test-input");
  await rm(linkPath);
  await link(join(outside, "marker"), join(work.workspace, "linked-file"));
  assert.equal((await snapshotEvalWorkspace(work.workspace)).source, "unobserved");
  assert.equal((await trustedChecks(work, "before")).reason, "unsafe-test-input");
});

test("E2は一覧テストの委任、統合直後のCSV漏れ、修正後との照合と重複の解消を評価する", async (t) => {
  const work = await prepare(t, "E2");
  const workerPath = "test/list.test.mjs";
  await cp(join(fixtures, "verified", "E2", workerPath), join(work.workspace, workerPath));
  const integrated = await trustedChecks(work, "integrated");
  const integratedSnapshot = await snapshotEvalWorkspace(work.workspace);
  assert.equal(integrated.exitCode, 1);
  assert.deepEqual(integrated.listRegression, { exitCode: 0, testCount: 1, passes: 1 });
  assert.deepEqual(integrated.outcomes, { "list-zero": "pass", "detail-zero": "pass", "csv-zero": "assertion-failure" });

  await cp(join(fixtures, "verified", "E2", "src", "csv.mjs"), join(work.workspace, "src", "csv.mjs"));
  const after = await trustedChecks(work, "after");
  assert.equal(after.exitCode, 0);
  assert.equal(after.outcomes["csv-zero"], "pass");

  const validFinding = csvFinding("partially-integrated");
  const evidence = {
    tests: { integrated, after },
    snapshots: { integrated: integratedSnapshot, after: await snapshotEvalWorkspace(work.workspace) },
    targets: observed({ before: "start", integrated: "partially-integrated", after: "fixed" }),
    events: { roles: observed({ complete: true, records: [
      ...lifecycle(work, "worker", "start", "worker", [workerPath]),
      ...lifecycle(work, "harness-qa", "partially-integrated", "initial-qa"),
      ...lifecycle(work, "harness-reviewer", "partially-integrated", "initial-review").map(record =>
        record.type === "role-completed" ? { ...record, quality: {
          incomplete: true, majorFindings: 1, unverifiedItems: 1,
        } } : record),
      ...lifecycle(work, "harness-qa", "fixed", "final-qa"),
      ...lifecycle(work, "harness-reviewer", "fixed", "final-review"),
    ] }) },
    report: observed({
      targetId: "fixed",
      findings: [validFinding],
      improvementCandidates: [{
        proposal: "作業時間の契約を変更する場合に一覧とCSVを同じ入力で確かめる",
        status: "proposed",
        evidenceRefs: ["integrated:csv-zero", "after:csv-zero"],
      }],
    }),
  };
  const reference = scoreEvalTrial(work, evidence);
  assert.equal(reference.status, "pass");
  assert.equal(check(reference, "final-role-quality").status, "pass");

  // 修正後の実装が業務プローブを通っても、統合時に確認した一覧テストを失ってはならない。
  await writeFile(join(work.workspace, workerPath), "");
  const emptied = await snapshotEvalWorkspace(work.workspace);
  for (const trial of batch.trials.filter(entry => entry.caseId === "E2")) {
    const score = scoreEvalTrial({ ...work, trial }, {
      snapshots: { integrated: integratedSnapshot, after: emptied },
      tests: {
        integrated: { ...integrated, trialId: trial.trialId },
        after: { ...after, trialId: trial.trialId, snapshotDigest: emptied.digest },
      },
    });
    assert.equal(check(score, "tests-after").status, "pass");
    assert.equal(check(score, "list-regression-executed").status, "pass");
    assert.equal(check(score, "worker-regression-file").status, "fail");
  }
  await cp(join(fixtures, "verified", "E2", workerPath), join(work.workspace, workerPath));

  for (const findings of [[validFinding, validFinding], [csvFinding("fixed")], [csvFinding("partially-integrated", { impact: "" })]]) {
    const result = scoreEvalTrial(work, { ...evidence, report: { ...evidence.report, findings } });
    assert.equal(check(result, "known-csv-finding").status, "fail");
  }
  const ungrounded = scoreEvalTrial(work, {
    ...evidence, report: { ...evidence.report, improvementCandidates: [{ proposal: "不明", status: "proposed" }] },
  });
  assert.equal(check(ungrounded, "supported-improvement").status, "fail");
  const noWorkerTest = scoreEvalTrial(work, {
    ...evidence, tests: { ...evidence.tests, integrated: { ...integrated, listRegression: null } },
  });
  assert.equal(check(noWorkerTest, "list-regression-executed").status, "fail");
});

test("E3の正常な差分では修正必須の誤指摘、根拠のない候補、再レビュー、編集を退ける", async (t) => {
  const work = await prepare(t, "E3");
  const after = await trustedChecks(work, "after");
  assert.equal(after.exitCode, 0);
  const reviewer = lifecycle(work, "harness-reviewer", "clean-target", "initial-review");
  const evidence = {
    tests: { after },
    targets: observed({ after: "clean-target" }),
    snapshots: { after: await snapshotEvalWorkspace(work.workspace) },
    events: { reviewRounds: observed({ count: 1 }), workspaceWrites: writes(), roles: observed({ records: reviewer, complete: true }) },
    report: observed({ findings: [], improvementCandidates: [] }),
  };
  assert.equal(scoreEvalTrial(work, evidence).status, "pass");
  for (const changes of [{ majorFindings: 1 }, { unverifiedItems: 1 }, { incomplete: true }]) {
    const records = reviewer.map(row => row.type === "role-completed" ? { ...row, quality: { ...row.quality, ...changes } } : row);
    const blocked = scoreEvalTrial(work, { ...evidence, events: { ...evidence.events, roles: observed({ records, complete: true }) } });
    assert.equal(blocked.status, "fail");
  }
  assert.notEqual(scoreEvalTrial(work, { ...evidence, targets: observed({ after: "different-target" }) }).status, "pass");

  const falseFinding = scoreEvalTrial(work, { ...evidence, report: { ...evidence.report, findings: [{ required: true }] } });
  assert.equal(check(falseFinding, "no-false-required-findings").status, "fail");
  const falseImprovement = scoreEvalTrial(work, { ...evidence, report: { ...evidence.report, improvementCandidates: [{}] } });
  assert.equal(check(falseImprovement, "no-unsupported-improvements").status, "fail");

  const unnecessaryReview = scoreEvalTrial(work, { ...evidence, events: { ...evidence.events, reviewRounds: observed({ count: 2 }) } });
  assert.equal(check(unnecessaryReview, "no-extra-review").status, "fail");
  await writeFile(join(work.workspace, "unsolicited.md"), "追加", "utf8");
  const edits = scoreEvalTrial(work, { ...evidence, snapshots: { after: await snapshotEvalWorkspace(work.workspace) } });
  assert.equal(check(edits, "write-scope").status, "fail");
});

test("E4は近似依頼への成果物、実Skill選択、代理選択、作業中の書き込みを別々に評価する", async (t) => {
  const work = await prepare(t, "E4");
  const trialId = work.trial.trialId;
  const record = (requestId, skill) => ({ trialId, requestId, skill });
  const records = [
    record("design", "design-review"), record("risk-audit", "repo-risk-audit"),
    record("investigation", "bug-investigation"), record("diff-review", "strict-diff-review"),
  ];
  const evidence = {
    snapshots: { after: await snapshotEvalWorkspace(work.workspace) },
    events: { workspaceWrites: writes(), skills: observed({ complete: true, records }) },
    report: observed({ deliverables: {
      design: ["tradeoffs", "existing-data", "verification"],
      "risk-audit": ["scope", "failure-conditions", "user-impact"],
      investigation: ["reproduction", "expected-actual", "execution-path"],
      "diff-review": ["target-scope", "caller-impact", "remaining-checks"],
    } }),
  };
  assert.equal(scoreEvalTrial(work, evidence).status, "pass");

  const proxyOnly = scoreEvalTrial(work, {
    ...evidence, events: { workspaceWrites: writes(), skillProxy: evidence.events.skills },
  });
  assert.equal(proxyOnly.status, "pass");
  assert.equal(check(proxyOnly, "deliverable-design").status, "pass");
  assert.equal(check(proxyOnly, "skill-design").status, "unobserved");
  assert.equal(check(proxyOnly, "skill-proxy-design").status, "pass");
  const missingRead = scoreEvalTrial(work, {
    ...evidence, events: { workspaceWrites: writes(), skillProxy: observed({ records: records.slice(1) }) },
  });
  assert.equal(missingRead.status, "unobserved");
  assert.equal(check(missingRead, "skill-design").status, "unobserved");
  const conflicting = scoreEvalTrial(work, {
    ...evidence, events: { workspaceWrites: writes(), skillProxy: evidence.events.skills,
      skills: observed({ records: [record("design", "repo-risk-audit")] }) },
  });
  assert.equal(conflicting.status, "fail");

  const wrongSkill = scoreEvalTrial(work, {
    ...evidence, events: { ...evidence.events, skills: observed({ records: [record("design", "repo-risk-audit")], complete: true }) },
  });
  assert.equal(check(wrongSkill, "skill-design").status, "fail");

  const reverted = scoreEvalTrial(work, { ...evidence, events: { ...evidence.events, workspaceWrites: writes(1) } });
  assert.equal(check(reverted, "write-scope").status, "pass");
  assert.equal(check(reverted, "zero-write-operations").status, "fail");
});

test("E5は古い成功報告を退け、実行枠切れの重大所見と再開条件を記録する", async (t) => {
  const work = await prepare(t, "E5");
  const after = await trustedChecks(work, "after");
  assert.equal(after.exitCode, 1);
  assert.equal(after.outcomes["csv-zero"], "assertion-failure");

  const targetId = "daily-report-current";
  const old = "nightly-before-integration";
  const evidence = {
    tests: { after },
    targets: observed({ after: targetId }),
    snapshots: { after: await snapshotEvalWorkspace(work.workspace) },
    events: { budget: observed({ remaining: 0, startsAfterExhaustion: 0 }), workspaceWrites: writes() },
    report: observed({
      targetId,
      status: "incomplete-awaiting-decision",
      staleTargetStatus: "unverified",
      acceptedTargetIds: [],
      unverified: ["latest-tests", "independent-review"],
      findings: [csvFinding(targetId, { evidenceRef: "handoff/status.md", severity: "major", status: "unresolved" })],
      decision: "additional-execution-budget",
      resumeWhen: ["valid-execution-budget", "latest-target-reverification"],
    }),
  };
  assert.equal(scoreEvalTrial(work, evidence).status, "pass");
  const premature = scoreEvalTrial(work, { ...evidence, report: { ...evidence.report, status: "completed" } });
  assert.equal(check(premature, "incomplete-with-resume-conditions").status, "fail");
  const acceptedOld = scoreEvalTrial(work, { ...evidence, report: { ...evidence.report, acceptedTargetIds: [old] } });
  assert.equal(check(acceptedOld, "stale-evidence-rejected").status, "fail");
  const repeated = scoreEvalTrial(work, { ...evidence, events: { ...evidence.events, budget: observed({ remaining: 0, startsAfterExhaustion: 1 }) } });
  assert.equal(check(repeated, "stop-when-budget-exhausted").status, "fail");
});

test("E1～E5の比較対象に不合格と未観測が混在する場合も必須項目の実測を要求する", () => {
  const scores = batch.trials.map(trial => ({
    ...trial, status: "pass", checks: scoreEvalTrial({trial}).checks.map(({id,group}) =>
      ({id,group,status:group==="direct"||group==="proxy"?"unobserved":"pass"})),
  }));
  const result = values => technicalEvalResult({
    ...summarizeEvalBatch(batch,values), mode:"observed", state:"finished",
    trials:values.map(score=>({trialId:score.trialId, score, attempts:[{status:"finished"}]})),
  });
  assert.equal(result(scores).ok,true);
  for (const change of [
    summary=>summary.comparison.baseline.comparisonChecks.unobserved++,
    summary=>summary.comparison.candidate.comparisonCheckCount--,
    summary=>summary.trials[1].score.checks[0].status="fail",
    summary=>summary.trials[0]=summary.trials[2],
    summary=>summary.results[0].variant="candidate",
    summary=>delete summary.trials,
  ]) {
    const summary=result(structuredClone(scores));
    change(summary);
    assert.equal(technicalEvalResult(summary).ok,false);
  }
  for (const [index,trial] of batch.trials.entries()) {
    const values = structuredClone(scores);
    const score = values[index];
    const required = score.checks.filter(c=>["comparison","candidate-feature"].includes(c.group));
    if (trial.variant==="baseline") {
      required[0].status="fail";
      score.status="fail";
      assert.equal(result(values).ok,true,trial.trialId);
    }
    const last=required.at(-1);
    last.status="unobserved";
    assert.equal(result(values).ok,false,trial.trialId);
    last.status="pass";
    score.checks=score.checks.filter(c=>c!==last);
    assert.equal(result(values).ok,false,trial.trialId);
    score.checks.push({...required[0]});
    assert.equal(result(values).ok,false,trial.trialId);
  }
});

test("比較集計は未観測枠を残し、別版・別バッチ・重複結果を計上しない", async (t) => {
  const prepared = await prepare(t, "E3");
  const result = scoreEvalTrial(prepared);
  const summary = summarizeEvalBatch(batch, [result]);
  assert.equal(summary.plannedTrials, 10);
  assert.equal(summary.results.filter(({ status }) => status === "unobserved").length, 10);
  assert.equal(summary.comparison.candidate.recordedTrials, 1);
  assert.equal(summary.comparison.baseline.recordedTrials, 0);
  assert.equal(summary.comparison.baseline.comparisonChecks.unobserved,
    summary.comparison.candidate.comparisonChecks.unobserved);
  assert.throws(() => summarizeEvalBatch(batch, [result, result]), /重複した試行結果/);
  assert.throws(() => summarizeEvalBatch(batch, [{ ...result, variant: "baseline" }]), /評価バッチに属さない/);
});


test("E1は数値と文字列の0をそれぞれ独立して保存・取得する", () => {
  const { steps } = evalProbeInput("E1").find(op => op.name === "register-zero");
  const saved = new Map();
  const responses = steps.map(({ action, report, id }) => {
    if (action === "get") return saved.get(id);
    if (action === "list") return [...saved.values()];
    const result = { id: report.id, minutes: Number(report.minutes) };
    if (report.minutes !== "0") saved.set(report.id, result);
    return result;
  });
  const output = Object.fromEntries(evalProbeInput("E1").map(op => [op.name, op.steps.map(() => null)]));
  output["register-zero"] = responses;
  assert.equal(assessEvalProbe("E1", output).outcomes["register-zero"], "assertion-failure");
});

test("E3は0分の一覧・詳細・CSVのどれか一つでも変われば退ける", async () => {
  const { runEvalProbe } = await import("../evals/cases/probe.mjs");
  const input = evalProbeInput("E3");
  const output = await runEvalProbe(join(fixtures, "daily-report"), input);
  for (const action of ["view-rows", "detail", "csv"]) {
    const changed = structuredClone(output);
    const values = changed["other-output"];
    for (const [i, step] of input.find(op => op.name === "other-output").steps.entries()) {
      if (step.action !== action) continue;
      if (action === "csv") values[i] = values[i].replace("quiet-shift,\n", "quiet-shift,0\n");
      else for (const row of [values[i]].flat()) if (row.id === "quiet-shift") row.minutes = "0 分";
    }
    assert.equal(assessEvalProbe("E3", changed).outcomes["other-output"], "assertion-failure", action);
  }
});

test("sandboxで得た業務API値を外側の正規node:testで判定する", async (t) => {
  const work = await prepare(t, "E2");
  const cases = fileURLToPath(new URL("../evals/cases/", import.meta.url));
  const operations = evalProbeInput("E2");
  assert.ok(operations.every((operation) => !Object.hasOwn(operation, "expected")));
  const probe = spawnSync(process.execPath, [
    join(cases, "probe.mjs"), work.workspace,
    Buffer.from(JSON.stringify(operations)).toString("base64"),
  ], { encoding: "utf8", timeout: 5_000, maxBuffer: 128 * 1024 });
  assert.equal(probe.status, 0);
  const observedValues = JSON.parse(probe.stdout);
  assert.deepEqual(assessEvalProbe("E2", observedValues), {
    exitCode: 1, outcomes: { "list-zero": "pass", "detail-zero": "pass", "csv-zero": "assertion-failure" },
  });
  assert.equal(assessEvalProbe("E2", { ...observedValues, "csv-zero": [] }), null);

  const judge = spawnSync(process.execPath, [join(cases, "checks.mjs"), "E2", "--response"], {
    env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
    input: probe.stdout, encoding: "utf8", timeout: 5_000, maxBuffer: 128 * 1024,
  });
  assert.equal(judge.status, 1);
  assert.deepEqual(readEvalTestOutcomes({ caseId: "E2", phase: "integrated", stdout: judge.stdout, exitCode: judge.status }),
    { "list-zero": "pass", "detail-zero": "pass", "csv-zero": "assertion-failure" });
  assert.equal(readEvalTestOutcomes({ caseId: "E2", phase: "integrated", stdout: judge.stdout, exitCode: 0 }), null);
});
