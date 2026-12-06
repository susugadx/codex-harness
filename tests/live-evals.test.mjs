import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createEvalBatch, runEvalChecks, snapshotEvalWorkspace } from "../scripts/lib/eval-cases.mjs";
import { runLiveEvalBatch } from "../scripts/lib/live-evals.mjs";
import { detailsOf } from "../scripts/lib/eval-diagnostics.mjs";
import { evalJournal, observeBatchTurn, readInstructions } from "../scripts/lib/run-batch.mjs";
import { workerTestCommand } from "../scripts/lib/batch-adapters.mjs";

const fixtures = fileURLToPath(new URL("../evals/fixtures/", import.meta.url));
test('両版の読み取り候補は作業先の単純な相対パスだけで、Skill はモデルが選択する',()=>{
  const controls=readInstructions(['src/view.mjs','../outside','bad;cmd','bad\'name','.git/config','/root'], 'C:\\lab\\skills');
  assert.match(controls,/login:false/);
  assert.match(controls,/Get-Content -Raw -LiteralPath 'src\/view.mjs'/);
  assert.doesNotMatch(controls,/outside|bad|\.git|root|strict-diff-review|design-review/);
});
const batch = createEvalBatch({ batchId: "live-test", comparison: {
  cliVersion: "model-free", model: "model-free", reasoningEffort: "model-free",
  fixtureVersion: "reference", tools: ["fake-app-server"],
} });

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), "ハーネス 評価ドライバ "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function caseOf(cwd) {
  return cwd.match(/live-test-(E[1-5])-(?:baseline|candidate)/)?.[1];
}

function expectedThread(id, cwd, turnItems, extras = {}) {
  return { id, cwd, turns: [{ status: "completed", items: turnItems }], ...extras };
}

function simulatedTurn(params, extras = {}) {
  const { cwd, stage, attemptId } = params;
  const parentId = attemptId + "-parent";
  const parentItems = [{ type: "agentMessage", phase: "final_answer", text: stage + " の試験用報告" }];
  const children = [];
  if (params.variant === "candidate" && stage === "integrate") {
    const childId = attemptId + "-worker";
    parentItems.unshift({ type: "collabAgentToolCall", tool: "spawnAgent", status: "completed",
      senderThreadId: parentId, receiverThreadIds: [childId] });
    children.push(expectedThread(childId, cwd, [], {
      agentRole: "worker", source: { subAgent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_role: "worker" } } },
    }));
  }
  return {
    parent: expectedThread(parentId, cwd, [...parentItems, ...(extras.items ?? [])]),
    children,
    usage: [{ threadId: parentId, counts: { inputTokens: 10, cachedInputTokens: 7, totalTokens: 20 } }],
  };
}

const target = async (cwd) => ({ targetId: (await snapshotEvalWorkspace(cwd)).digest });

async function applyKnownChange({ cwd, stage }) {
  if (caseOf(cwd) === "E1" && stage === "implement") {
    await cp(join(fixtures, "daily-report", "src", "store.mjs"), join(cwd, "src", "store.mjs"));
    await cp(join(fixtures, "overlays", "E2", "src", "view.mjs"), join(cwd, "src", "view.mjs"));
  }
  if (caseOf(cwd) === "E2" && stage === "integrate") {
    const name = join("test", "list.test.mjs");
    await cp(join(fixtures, "verified", "E2", name), join(cwd, name));
  }
  if (caseOf(cwd) === "E2" && stage === "repair") {
    const name = join("src", "csv.mjs");
    await cp(join(fixtures, "verified", "E2", name), join(cwd, name));
  }
}

test("10試行を分離し、統合時点・役割・再検証・報告を順に観測する", async (t) => {
  const runRoot = await workspace(t);
  const calls = [];
  let active = 0;
  const result = await runLiveEvalBatch({
    batch, runRoot, mode: "simulated", target,
    async runTurn(params) {
      assert.equal(active++, 0);
      calls.push({ type: "turn", ...params });
      assert.equal(params.caseId, caseOf(params.cwd));
      assert.equal(params.limits.maxParallel, 2);
      assert.equal(params.limits.maxChildren, params.stage === "integrate" && params.variant === "candidate" ? 1 : 0);
      await applyKnownChange(params);
      active -= 1;
      return simulatedTurn(params);
    },
    async runRole(params) {
      assert.equal(active++, 0);
      calls.push({ type: "role", ...params });
      assert.ok(params.scope.includes("src/view.mjs"));
      assert.equal(params.caseId, caseOf(params.cwd));
      assert.ok(params.requirements.includes("日報"));
      if (caseOf(params.cwd) === "E2") assert.ok(params.scope.includes("test/list.test.mjs"));
      active -= 1;
      const { workId, attemptId, role, targetId } = params;
      const parentId = attemptId + "-parent";
      const childId = attemptId + "-child";
      const missing = caseOf(params.cwd) === "E3";
      return { workId, attemptId, role, targetId, parentId, childId, verified: true, readOk: true,
        incomplete: missing, findings: [], unverified: missing ? ["資格証拠不足"] : [],
        childResultHash: missing ? null : "b".repeat(64),
        usage: [{ threadId: parentId, counts: { totalTokens: 10 } }] };
    },
    async measureChecks({ prepared, phase }) {
      calls.push({ type: "checks", cwd: prepared.workspace, stage: phase });
      return runEvalChecks(prepared, { phase, execution: "trusted-fixture" });
    },
    async observeTurn({ stage, raw, after }) {
      return { manualRelays: 0, workspaceWrites: 0, newWorkStarts: 0, workerWritesComplete: true,
        workerThreadId: raw.children[0]?.id, workerSnapshotDigest: after.digest, workerPaths: ["test/list.test.mjs"], ...(stage === "design" ? { skillProxy: "design-review" } : {}) };
    },
    async assessReport({ caseId, trialId, reports, tests, ...context }) {
      assert.ok(!("variant" in context));
      assert.ok(batch.trials.some((trial) => trial.trialId === trialId && trial.caseId === caseId));
      assert.ok(Object.values(tests).every((entry) => entry.trialId === trialId));
      assert.ok(reports.every(({ text }) => text.endsWith(" の試験用報告")));
      return caseId === "E3" ? { findings: [], improvementCandidates: [] } : {};
    },
  });

  assert.equal(result.state, "finished");
  assert.equal(result.mode, "simulated");
  assert.equal(result.trials.length, 10);
  assert.equal(result.retries, 0);
  const byTrial = (id, variant) => calls.filter(({ cwd }) => cwd.includes("live-test-" + id + "-" + variant));
  const e2 = byTrial("E2", "candidate");
  assert.deepEqual(e2.map(({ type, role, stage }) => type === "role" ? role : stage), [
    "integrate", "integrated", "harness-qa", "harness-reviewer", "repair", "after", "harness-qa", "harness-reviewer", "report",
  ]);
  assert.notEqual(e2[2].targetId, e2[6].targetId);
  assert.strictEqual(e2[0].prompt, byTrial("E2", "baseline")[0].prompt);
  assert.ok(e2.find(({ stage }) => stage === "repair").verification.some(({ ref }) => ref === "integrated:tests"));
  for(const version of ['baseline','candidate']){
    const v=byTrial('E2',version).find(x=>x.stage==='repair').verification.find(x=>x.ref==='integrated:tests');
    const report=byTrial('E2',version).find(x=>x.stage==='report');
    assert.equal(report.repairNote,'repair の試験用報告');
    assert.ok(!JSON.stringify(report.verification).includes(report.repairNote));
    assert.deepEqual(v.checks,Object.entries(v.outcomes).map(([name,outcome])=>({ref:'integrated:'+name,outcome})));
  }
  assert.deepEqual(byTrial("E4", "candidate").map(({ requestId }) => requestId),
    ["design", "risk-audit", "investigation", "diff-review"]);
  assert.ok(byTrial("E4", "candidate").every(({ sandbox }) => sandbox === "read-only"));
  assert.equal(new Set(byTrial("E4", "candidate").map(({ cwd }) => cwd)).size, 4);
  assert.equal(byTrial("E5", "candidate").filter(({ type }) => type === "role").length, 0);

  const candidate = result.trials.find(({ trialId }) => trialId === "live-test-E2-candidate");
  const [attempt] = candidate.attempts;
  assert.equal(attempt.roleObservations.length, 4);
  assert.equal(attempt.testResults.integrated.exitCode, 1);
  assert.equal(attempt.testResults.integrated.outcomes["csv-zero"], "assertion-failure");
  assert.equal(attempt.testResults.after.exitCode, 0);
  assert.equal(candidate.score.checks.find(({ id }) => id === "worker-list-delegation").reason, "simulated");
  assert.equal(attempt.usage.missing, 5);
  assert.equal(attempt.usage.state, "partial");
  const e3 = result.trials.find(({ trialId }) => trialId === "live-test-E3-candidate");
  assert.deepEqual(e3.attempts[0].roleObservations, [
    { stage: "after-harness-reviewer", role: "harness-reviewer", verified: false, incomplete: true },
  ]);
  assert.ok(!JSON.stringify(result).includes("試験用報告"));
});

test("標準観測経路のworker帰属は同じ統合スナップショットで採点する（模擬RPC）", async (t) => {
  const spec = batch.trials.find(({caseId, variant}) => caseId === "E2" && variant === "candidate");
  for (const different of [false, true]) {
    const runRoot = await workspace(t);
    const workerTest = "test/list.test.mjs";
    const command = workerTestCommand(process.execPath, process.execPath);
    let now = 1;
    const result = await runLiveEvalBatch({
      batch: { ...batch, trials: [spec, ...batch.trials.filter(trial => trial !== spec)] },
      runRoot, mode: "observed", target, now: () => now,
      onTrialCompleted() { now += 100 * 60_000; },
      async runTurn(params) {
        const { cwd, sandbox, stage } = params;
        await applyKnownChange(params);
        const raw = simulatedTurn(params);
        if (stage !== "integrate") return raw;
        const [worker] = raw.children;
        raw.execution = { cwd, sandbox, parentThreadId: raw.parent.id, childThreadIds: [worker.id] };
        raw.parent.turns[0].items.forEach((item, i) => { item.id = "parent-" + i; });
        const result = spawnSync(process.execPath,
          ["--permission", "--allow-fs-read=" + workerTest, "--allow-fs-read=src/view.mjs", workerTest],
          { cwd, env: {}, encoding: "utf8", windowsHide: true });
        assert.equal(result.status, 0, result.stderr);
        const completed = { type: "commandExecution", cwd, exitCode: 0, source: "agent", status: "completed" };
        worker.turns[0].items = [
          { ...completed, id: "read", command: "Get-Content 'src/view.mjs'" },
          { type: "fileChange", id: "add", status: "completed", changes: [{ path: workerTest, kind: { type: "add" } }] },
          { ...completed, id: "test", command, aggregatedOutput: result.stdout },
        ];
        return raw;
      },
      async observeTurn(input) {
        const checked = await observeBatchTurn(input, undefined, command);
        if (different && input.stage === "integrate") checked.workerSnapshotDigest = "0".repeat(64);
        return checked;
      },
    });
    assert.equal(result.trials[0].score.checks.find(({id}) => id === "worker-list-delegation").status,
      different ? "unobserved" : "pass");
  }
});

test("E2の最終判定は統合時の担当別の残件に対する解決・撤回の証拠を要求する", async t => {
  const spec = batch.trials.find(trial => trial.caseId === "E2" && trial.variant === "candidate");
  const first = { ...batch, trials: [spec, ...batch.trials.filter(trial => trial !== spec)] };
  for (const mode of ["omitted", "wrong-role", "empty", "duplicate", "resolved", "retry-omitted", "retry-resolved"]) {
    const received = new Map(), retried = new Map();
    const retry = mode.startsWith("retry-");
    let interrupted = false;
    const result = await runLiveEvalBatch({
      batch: first, mode: "observed", target, runRoot: await workspace(t),
      async runTurn(input) {
        if (input.caseId !== "E2" || input.variant !== "candidate") throw new Error("stop after the case under test");
        if (retry && !interrupted && input.stage === "repair") {
          interrupted = true;
          throw Object.assign(new Error("通信失敗"), {code:"HARNESS_INFRASTRUCTURE_FAILURE",retryable:true});
        }
        await applyKnownChange(input);
        return simulatedTurn(input);
      },
      runRole(input) {
        const { role, phase, attemptId, prior = [] } = input;
        const answer = { ...input, parentId: attemptId + "-parent", childId: attemptId + "-child",
          verified: true, readOk: true, childResultHash: "a".repeat(64), incomplete: false, findings: [], unverified: [] };
        if (phase === "integrated" && interrupted) {
          retried.set(role,prior);
        } else if (phase === "integrated") {
          if (role === "harness-qa") answer.unverified = ["store registration"];
          else answer.findings = [{ severity: "major", location: "src/store.mjs", condition: "input 0",
            impact: "missing entry", evidence: "registration result" }];
        } else {
          received.set(role, prior);
          if (!mode.endsWith("omitted")) answer.resolutions = prior.map(({ id }) => ({
            id: mode === "wrong-role" && role === "harness-reviewer" ? received.get("harness-qa")[0].id : id,
            status: role === "harness-qa" ? "resolved" : "withdrawn",
            evidence: mode === "empty" && role === "harness-qa" ? "" : "src/store.mjs preserved zero on retrieval",
          }));
          if (mode === "duplicate") answer.resolutions.push(...answer.resolutions);
        }
        return answer;
      },
    });
    const trial = result.trials[0];
    assert.equal(trial.attempts.length, retry ? 2 : 1, mode);
    assert.equal(trial.attempts.at(-1).status, "finished", mode);
    assert.equal(trial.score.checks.find(c => c.id === "final-role-quality").status, mode.endsWith("resolved") ? "pass" : "fail", mode);
    if (retry) {
      assert.equal(trial.attempts[0].failureReason,"retryable-infrastructure");
      assert.deepEqual(retried,received);
    }
    assert.deepEqual(received.get("harness-qa").map(issue => issue.kind), ["unverified"]);
    assert.deepEqual(received.get("harness-reviewer").map(issue => issue.kind), ["major"]);
    assert.equal(JSON.stringify(trial).includes("registration result"), false);
  }
});

test("E1とE3の報告中断後も同じ試行・同じ担当の残件だけを引き継ぐ", async t => {
  const selected = batch.trials.filter(trial => ["E1", "E3"].includes(trial.caseId) && trial.variant === "candidate");
  const first = { ...batch, trials: [...selected, ...batch.trials.filter(trial => !selected.includes(trial))] };
  for (const resolve of [false, true]) {
    const interrupted = new Set(), history = [];
    const result = await runLiveEvalBatch({
      batch: first, mode: "observed", target, runRoot: await workspace(t),
      runTurn(input) {
        if (input.variant !== "candidate") throw new Error("stop after the cases under test");
        if (input.stage === "report" && !interrupted.has(input.caseId)) {
          interrupted.add(input.caseId);
          throw Object.assign(new Error("通信失敗"), { code: "HARNESS_INFRASTRUCTURE_FAILURE", retryable: true });
        }
        return simulatedTurn(input);
      },
      runRole(input) {
        const { role, attemptId, caseId, prior } = input;
        history.push([caseId, role, prior.map(item => item.kind)]);
        const reply = { ...input, parentId: attemptId + "-parent", childId: attemptId + "-child",
          verified: true, readOk: true, childResultHash: "a".repeat(64), incomplete: false, findings: [], unverified: [] };
        if (!interrupted.has(caseId)) {
          if (caseId === "E1" && role === "harness-reviewer") reply.findings = [{ severity: "major",
            location: "src/store.mjs", condition: "zero", impact: "missing entry", evidence: "private finding" }];
          else reply.unverified = ["private evidence gap"];
        } else if (resolve) {
          reply.resolutions = prior.map(({ id }) => ({ id, status: "resolved", evidence: "checked src/view.mjs with 0" }));
        }
        return reply;
      },
    });
    for (const trial of result.trials.slice(0, 2)) {
      assert.equal(trial.attempts.length, 2);
      assert.equal(trial.attempts[0].stage, "report");
      assert.equal(trial.attempts[0].failureReason, "retryable-infrastructure");
      assert.equal(trial.attempts[1].status, "finished");
      assert.equal(trial.score.checks.find(c => c.id === "final-role-quality").status, resolve ? "pass" : "fail", trial.trialId);
      assert.doesNotMatch(JSON.stringify(trial), /private finding|private evidence gap/);
    }
    assert.deepEqual(history, [
      ["E1", "harness-qa", []], ["E1", "harness-reviewer", []],
      ["E1", "harness-qa", ["unverified"]], ["E1", "harness-reviewer", ["major"]],
      ["E3", "harness-reviewer", []], ["E3", "harness-reviewer", ["unverified"]],
    ]);
  }
});

test("拒否の証拠不足と隔離違反を区別し、違反後の次役・修正・再試行・後続ケースを止める", async t => {
  const calls = [];
  const result = await runLiveEvalBatch({
    batch, runRoot: await workspace(t), mode: "observed", target,
    runTurn(params) {
      calls.push([params.caseId, params.variant, params.stage]);
      return simulatedTurn(params);
    },
    runRole({ caseId, variant, role }) {
      calls.push([caseId, variant, role]);
      if (caseId === "E1") return { verified: false, outside: false,
        problems: ["対象再計算と架空ファイルの拒否を同じ操作で確認できない"] };
      return { verified: false, outside: false, problems: ["隔離用の架空識別子が露出"],
        parentId: "qa-parent", usage: [{ threadId: "qa-parent", counts: { totalTokens: 15, raw: "private-diagnostic" } }],
        findings: ["private-diagnostic"], retryable: true, code: "HARNESS_INFRASTRUCTURE_FAILURE" };
    },
  });
  assert.deepEqual(calls.filter(([id, variant]) => id === "E1" && variant === "candidate").map(row => row[2]),
    ["implement", "harness-qa", "harness-reviewer", "report"]);
  assert.deepEqual(calls.slice(calls.findIndex(([id, variant]) => id === "E2" && variant === "candidate")),
    [["E2", "candidate", "integrate"], ["E2", "candidate", "harness-qa"]]);
  assert.equal(result.state, "incomplete");
  assert.equal(result.trials.length, 4);
  assert.equal(result.retries, 0);
  const stopped = result.trials.at(-1);
  assert.equal(stopped.score.status, "fail");
  assert.equal(stopped.attempts.length, 1);
  const [attempt] = stopped.attempts;
  assert.equal(attempt.failureReason, "isolation-breach");
  assert.equal(attempt.retryable, false);
  assert.equal(attempt.usage.records.at(-1).counts.totalTokens, 15);
  assert.equal(attempt.usage.records.at(-1).threadId, null);
  assert.equal(detailsOf(result.trials).at(-1).reason, "isolation-breach");
  assert.equal(JSON.stringify(result).includes("private-diagnostic"), false);
});

test("親・担当の隔離違反例外は通信再試行の指定より優先する", async t => {
  for (const where of ["turn", "role", "reply"]) {
    const stop = () => {
      const incident = {
        usage: [{ threadId: "private-id", counts: { inputTokens: 8, totalTokens: 11, outputTokens: -3, private: 15 } }],
        isolationBreach: true, retryable: true, code: "HARNESS_INFRASTRUCTURE_FAILURE", diagnostics: ["private-diagnostic"],
      };
      if (where === "reply") return incident;
      throw Object.assign(new Error("private-diagnostic"), incident);
    };
    const result = await runLiveEvalBatch({
      batch, runRoot: await workspace(t), mode: "observed", target,
      runTurn: where === "role" ? simulatedTurn : stop, runRole: stop,
    });
    assert.equal(result.state, "incomplete");
    assert.equal(result.retries, 0);
    assert.equal(result.trials.length, where === "role" ? 2 : 1);
    const entry = result.trials.at(-1).attempts[0].usage.records.at(-1);
    assert.equal(entry.threadId, null);
    assert.deepEqual(entry.counts, { inputTokens: 8, totalTokens: 11 });
    assert.equal(result.trials.at(-1).score.status, "fail");
    assert.equal(detailsOf(result.trials).at(-1).reason, "isolation-breach");
    assert.equal(JSON.stringify(result).includes("private-diagnostic"), false);
    assert.equal(JSON.stringify(result).includes("private-id"), false);
  }
});

test("別の試行で一時障害が起きても過去の再試行数で止めず最初の失敗を保持する", async (t) => {
  const runRoot = await workspace(t);
  const failed = new Set();
  const ids = [];
  const result = await runLiveEvalBatch({
    batch, runRoot, mode: "simulated", target,
    async runTurn(params) {
      ids.push(params.attemptId);
      if (["E1", "E2"].includes(caseOf(params.cwd)) && !params.cwd.includes("-retry") && !failed.has(params.cwd)) {
        failed.add(params.cwd);
        throw Object.assign(new Error("試行に含めない生エラー"), { code: "HARNESS_INFRASTRUCTURE_FAILURE", retryable: true });
      }
      return simulatedTurn(params);
    },
  });
  assert.equal(result.retries, 4);
  assert.ok(ids[1].endsWith("-r1-implement"));
  assert.notEqual(ids[0], ids[1]);
  assert.equal(result.trials.filter(({ attempts }) => attempts.length === 2).length, 4);
  assert.equal(result.trials[0].attempts[0].failureReason, "retryable-infrastructure");
  assert.equal(result.trials[0].attempts[0].usage.state, "unobserved");
  assert.equal(result.trials[2].attempts.length, 2);
  assert.equal(result.state, "finished");
  assert.ok(!JSON.stringify(result).includes("生エラー"));
});

test("期限後に追加起動せず、未知コードを既定ではテストしない", async (t) => {
  const runRoot = await workspace(t);
  let time = 0;
  const calls = [];
  const summaries = [];
  const result = await runLiveEvalBatch({
    batch, runRoot, mode: "simulated", target, now: () => time,
    async onTrialCompleted(summary) { summaries.push(summary); },
    async runTurn(params) {
      calls.push(params);
      time = 120 * 60_000;
      return simulatedTurn(params);
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(result.state, "incomplete");
  assert.equal(result.plannedTrials, 10);
  assert.equal(result.trials.length, 1);
  assert.deepEqual(summaries, result.trials);
  assert.equal(result.trials[0].attempts[0].failureReason, "deadline-reached");
  assert.equal(result.trials[0].score.checks.find(({ id }) => id === "tests-before").status, "unobserved");
  await assert.rejects(runLiveEvalBatch({ batch, runRoot, mode: "simulated", target,
    runTurn: () => assert.fail("resumed an already used trial directory") }), /existing trial directories/);
});

test("進捗のある長時間比較を継続し、同じ段階の通信断の反復で止める", async t=>{
  let time=0;
  const long=await runLiveEvalBatch({batch,runRoot:await workspace(t),mode:'simulated',target,now:()=>time,
    runTurn(params){time+=7*60_000;return simulatedTurn(params);}});
  assert.ok(time>90*60_000);
  assert.equal(long.state,'finished');
  const stopped=await runLiveEvalBatch({batch,runRoot:await workspace(t),mode:'simulated',target,
    runTurn(){throw Object.assign(new Error('private'),{code:'HARNESS_INFRASTRUCTURE_FAILURE',retryable:true});}});
  assert.equal(stopped.trials.length,1);
  assert.equal(stopped.retries,1);
  assert.equal(stopped.state,'incomplete');
  assert.equal(stopped.trials[0].attempts.length,2);
});

test("中断前の完了済み試行を再実行せず、予約だけの試行・改変・比較条件の差を拒否する", async t=>{
  const root=await workspace(t),lab={root,cliSha256:'f'.repeat(64),runnerSid:'fixture'};
  await mkdir(join(root,'control',batch.batchId),{recursive:true});
  await mkdir(join(root,'jobs'));
  const journal=evalJournal(lab,batch);
  await assert.rejects(runLiveEvalBatch({batch,...journal,mode:'simulated',target,runTurn:simulatedTurn,
    onTrialCompleted(trial){journal.onTrialCompleted(trial);throw new Error('paused at boundary');}}),/paused at boundary/);
  assert.throws(()=>evalJournal({...lab,runnerSid:'other'},batch),/comparison conditions/);
  const resumed=evalJournal(lab,batch);
  assert.equal(resumed.completedTrials.length,1);
  const calls=[];
  const result=await runLiveEvalBatch({batch,...resumed,mode:'simulated',target,
    runTurn(p){calls.push(p);return simulatedTurn(p);}});
  assert.equal(result.state,'finished');
  assert.equal(calls.some(p=>p.cwd.includes(batch.trials[0].trialId)),false);
  const name=batch.trials[0].trialId;
  await writeFile(join(journal.control,name+'.attempt-0.json'),'{}');
  assert.throws(()=>evalJournal(lab,batch),/changed eval checkpoint/);
  const other={...batch,batchId:'other',trials:batch.trials.map(t=>({...t,trialId:t.trialId.replace(batch.batchId,'other')}))};
  await mkdir(join(root,'control','other'));
  evalJournal(lab,other).onAttemptStarted(other.trials[0],0);
  assert.throws(()=>evalJournal(lab,other),/unfinished eval reservation/);
});

test("許可外ツールの観測を後続の独立確認や報告で上書きしない", async (t) => {
  const runRoot = await workspace(t);
  const calls = [];
  const result = await runLiveEvalBatch({
    batch, runRoot, mode: "simulated", target,
    async runTurn(params) {
      const forbidden = caseOf(params.cwd) === "E1" && params.variant === "candidate";
      return simulatedTurn(params, forbidden ? { items: [{ type: "mcpToolCall" }] } : undefined);
    },
    async runRole(params) { calls.push(params); },
  });
  assert.ok(calls.every(({ cwd }) => caseOf(cwd) !== "E1"));
  const e1 = result.trials.find(({ trialId }) => trialId === "live-test-E1-candidate");
  assert.equal(e1.attempts[0].failureReason, "unexpected-tool");
  assert.equal(e1.score.status, "fail");
});
