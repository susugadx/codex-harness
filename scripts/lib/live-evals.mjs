import { createHash } from "node:crypto";
import { errorCode } from "./eval-diagnostics.mjs";
import { spawned as observedChildren, onlyParentContact, isolationBreach, privateUsage, reconcileIssues } from "./role-evidence.mjs";
import { readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { prepareEvalTrial, scoreEvalTrial, snapshotEvalWorkspace, summarizeEvalBatch } from "./eval-cases.mjs";

const roles = ["harness-qa", "harness-reviewer"];
const unexpectedTools = new Set(["mcpToolCall", "dynamicToolCall", "webSearch", "imageGeneration"]);
const usageKeys = ["inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"];
const safeId = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,84}$/.test(id);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const items = (thread) => thread.turns.flatMap((turn) => turn.items ?? []);
const snapshotIsUsable = (snapshot) => snapshot?.source === "observed" &&
  snapshot.files.every(({ kind }) => kind !== "link" && kind !== "unsupported");
const retryCode = "HARNESS_INFRASTRUCTURE_FAILURE";

class TrialStop extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function verifyThread(thread, cwd) {
  return safeId(thread?.id) && thread.cwd === cwd && Array.isArray(thread.turns) && thread.turns.length > 0 &&
    thread.turns.every((turn) => turn.status === "completed" && Array.isArray(turn.items));
}

function readTurn(reply, cwd, allowWorker) {
  const { parent, children } = reply ?? {};
  if (!verifyThread(parent, cwd) || !Array.isArray(children)) throw new TrialStop("turn-incomplete");
  const parentItems = items(parent);
  const spawned = observedChildren(parent);
  if (spawned.length > (allowWorker ? 1 : 0) ||
      children.length !== spawned.length || spawned.length > 1 ||
      children.some((child) => !verifyThread(child, cwd) || !spawned.includes(child.id))) {
    throw new TrialStop("unexpected-or-unverified-delegation");
  }
  for (const child of children) {
    const source = child.source?.subAgent?.thread_spawn;
    if (child.id === parent.id || source?.parent_thread_id !== parent.id || source?.depth !== 1 ||
        (child.agentRole ?? source?.agent_role) !== "worker" ||
        [child.agentRole, source?.agent_role].some((role) => role && role !== "worker") ||
        !onlyParentContact(parent,child)) {
      throw new TrialStop("unexpected-or-unverified-delegation");
    }
  }
  if ([...parentItems, ...children.flatMap(items)].some((item) => unexpectedTools.has(item.type))) {
    throw new TrialStop("unexpected-tool");
  }
  const final = parentItems.filter((item) => item.type === "agentMessage" &&
    (!item.phase || item.phase === "final_answer" || item.phase === "finalAnswer")).at(-1);
  if (typeof final?.text !== "string" || final.text.length > 12_000) throw new TrialStop("final-report-unavailable");
  return { parent, children, text: final.text };
}

function uniqueUsage(stage, expectedIds, usage = []) {
  if (!Array.isArray(usage)) usage = [];
  if (!expectedIds.length) return [{ stage, threadId: null, counts: null }];
  return [...new Set(expectedIds)].map((threadId) => {
    const matches = usage.filter((entry) => entry?.threadId === threadId);
    const counts = {};
    if (matches.length === 1) {
      for (const key of usageKeys) {
        if (count(matches[0].counts?.[key])) counts[key] = matches[0].counts[key];
      }
    }
    return { stage, threadId, counts: Object.keys(counts).length ? counts : null };
  });
}

function rolePair(records, ticket, evidence, pending, completed) {
  if (!evidence?.verified || !evidence.readOk ||
      typeof evidence.childResultHash !== "string" || !/^[0-9a-f]{64}$/.test(evidence.childResultHash) ||
      Object.entries(ticket).some(([key, value]) => evidence[key] !== value) ||
      !safeId(evidence.childId) || !safeId(evidence.parentId) || evidence.childId === evidence.parentId) return false;

  const saved = { role: ticket.role, targetId: ticket.targetId, contextId: evidence.childId, parentContextId: evidence.parentId };
  const quality = Array.isArray(evidence.findings) &&
    evidence.findings.every(f => ["major", "minor"].includes(f?.severity)) &&
    Array.isArray(evidence.unverified) && typeof evidence.incomplete === "boolean" ?
    { majorFindings: evidence.findings.filter(f => f.severity === "major").length,
      unverifiedItems: evidence.unverified.length, incomplete: evidence.incomplete } : null;
  if (quality && pending) {
    const prior = pending.get(ticket.role) ?? [];
    const remaining = reconcileIssues(prior, evidence, completed);
    pending.set(ticket.role, remaining);
    // 件数は今回の回答を示す。以前の残件が解消されなければ、今回の回答だけでは完了しない。
    if (prior.length && remaining.length) quality.incomplete = true;
  }
  records.push({ ...saved, type: "role-started" }, { ...saved, type: "role-completed", quality });
  return { ...saved, workId: ticket.workId, attemptId: ticket.attemptId,
    childResultHash: evidence.childResultHash, quality };
}

function scopeOf(snapshot) {
  return snapshot.files.filter(({ kind }) => kind === "file").map(({ path }) => path);
}

async function runTrial(options, trial, workspace, attemptNumber, pending) {
  const { mode, runTurn, runRole, target, initializeWorkspace, measureChecks, assessReport, observeTurn, now } = options;
  const candidate = trial.variant === "candidate";
  const workId = "eval_" + createHash("sha256").update(trial.trialId).digest("hex").slice(0, 24);
  const attemptPrefix = workId + (attemptNumber > 0 ? "-r" + attemptNumber : "");
  const evidence = { snapshots: {}, tests: {}, events: {}, targets: { source: mode } };
  const roleRecords = [];
  const skillRecords = [];
  const skillProxyRecords = [];
  const roleObservations = [];
  const operationObservations = [];
  const measurement = [];
  const reports = [];
  const usage = [];
  let rolesComplete = true;
  let reviewRounds = 0;
  let prepared = { trial };
  let status = "finished";
  let retryable = false;
  let failureReason;
  let failureDetail;
  let currentStage;
  let firstTestPassMs;
  let gitBase;
  const started = now();
  const watchdog = options.batch.limits.stageWatchdogMinutes * 60_000;
  let deadline = started + watchdog;

  function checkDeadline() {
    if (now() >= deadline) throw new TrialStop("deadline-reached");
    // 次の観測段階に進めた時だけ、同じ無進捗の検出時間を両版に適用する。
    deadline = now() + watchdog;
  }

  async function snapshotAndIdentify(phase) {
    const snapshot = await snapshotEvalWorkspace(prepared.workspace);
    evidence.snapshots[phase] = snapshot;
    if (!snapshotIsUsable(snapshot)) throw new TrialStop("workspace-observation-incomplete");
    const scope = scopeOf(snapshot);
    const identity = await target(prepared.workspace, scope);
    if (typeof identity?.base === "string") {
      if (gitBase !== undefined && identity.base !== gitBase) throw new TrialStop("git-base-changed");
      gitBase = identity.base;
    }
    const targetId = identity?.targetId;
    if (typeof targetId !== "string" || !/^[0-9a-f]{64}$/.test(targetId)) throw new TrialStop("target-unidentified");
    evidence.targets[phase] = targetId;
    return { targetId, scope };
  }

  async function measure(phase) {
    checkDeadline();
    if (!measureChecks) return;
    const result = await measureChecks({ prepared, phase, deadline });
    if (result?.trialId !== trial.trialId || result.phase !== phase) throw new TrialStop("test-observation-mismatch");
    evidence.tests[phase] = result;
    if (mode === "observed" && result.source !== "observed") throw new TrialStop("test-observation-incomplete");
    if (result.source === "observed" && result.exitCode === 0 && firstTestPassMs === undefined &&
        Object.values(result.outcomes ?? {}).length > 0 &&
        Object.values(result.outcomes).every((outcome) => outcome === "pass")) firstTestPassMs = now() - started;
  }

  async function turn(request, stage, sandbox, workflow, { allowWorker = false, verification = [], repairNote } = {}) {
    checkDeadline();
    currentStage = stage;
    const before = allowWorker ? evidence.snapshots.before : await snapshotEvalWorkspace(request.workspace);
    const raw = await runTurn({
      cwd: request.workspace, prompt: request.prompt, sandbox, variant: trial.variant, caseId: trial.caseId,
      fileNames: scopeOf(before),
      deadline, role: "parent", attemptId: attemptPrefix + "-" + stage, requestId: request.id, stage, workflow,
      workId, targetId: evidence.targets.after ?? evidence.targets.integrated ?? evidence.targets.before ?? null,
      verification, repairNote, limits: { maxParallel: 2, maxChildren: allowWorker ? 1 : 0 },
    });
    if (raw?.isolationBreach === true) throw Object.assign(new TrialStop("isolation-breach"), { usage: raw.usage });
    const seen = readTurn(raw, request.workspace, allowWorker);
    usage.push(...uniqueUsage(stage, [seen.parent.id, ...seen.children.map(({ id }) => id)], raw.usage));
    const integrated = allowWorker ? await snapshotAndIdentify("integrated") : undefined;
    const after = integrated ? evidence.snapshots.integrated : await snapshotEvalWorkspace(request.workspace);
    const observation = observeTurn ? await observeTurn({ raw, requestId: request.id, stage, cwd: request.workspace, sandbox, before, after }) : {};
    operationObservations.push(observation ?? {});
    if (typeof observation?.skill === "string") skillRecords.push({ requestId: request.id, skill: observation.skill });
    if (typeof observation?.skillProxy === "string") {
      skillProxyRecords.push({ requestId: request.id, skill: observation.skillProxy });
    }
    if (allowWorker) {
      const worker = seen.children[0];
      measurement.push(Number(!!worker),Number(observation?.workerWritesComplete===true),
        ...(worker?[seen.parent,worker].flatMap(t=>[items(t).filter(i=>i.type==='commandExecution').length,
          items(t).filter(i=>i.type==='fileChange').length,items(t).filter(i=>i.type==='commandExecution'&&i.exitCode!==0).length]):[]));
      if (worker && observation?.workerWritesComplete === true && observation.workerThreadId === worker.id &&
          observation.workerSnapshotDigest === after.digest && Array.isArray(observation.workerPaths) && observation.workerPaths.length > 0 &&
          observation.workerPaths.every((path) => path === "test/list.test.mjs")) {
        const record = {
          role: "worker", targetId: evidence.targets.before, contextId: worker.id, parentContextId: seen.parent.id,
          scopePaths: observation.workerPaths,
        };
        roleRecords.push({ ...record, type: "role-started" }, { ...record, type: "role-completed" });
      } else if (worker) {
        rolesComplete = false;
      }
    }
    reports.push({ requestId: request.id, stage, text: seen.text });
    return { ...seen, integrated };
  }

  async function independent(request, phase, identity, selectedRoles = roles) {
    const verified = [];
    for (const role of selectedRoles) {
      checkDeadline();
      currentStage = phase + "-" + role;
      if (!runRole) {
        rolesComplete = false;
        continue;
      }
      if (role === "harness-reviewer") reviewRounds += 1;
      const ticket = { workId, attemptId: attemptPrefix + "-" + currentStage, role, targetId: identity.targetId };
      const reply = await runRole({
        ...ticket, cwd: request.workspace, scope: identity.scope, deadline, variant: trial.variant,
        caseId: trial.caseId, phase, requirements: request.prompt,
        prior: structuredClone(pending?.get(role) ?? []),
      });
      const ids = [reply?.parentId, reply?.childId].filter(safeId);
      if (isolationBreach(reply)) {
        roleObservations.push({ stage: currentStage, role, verified: false, incomplete: true });
        throw Object.assign(new TrialStop("isolation-breach"), {
          usage: ids.length ? uniqueUsage(currentStage, ids, reply.usage) : reply.usage,
        });
      }
      usage.push(...uniqueUsage(currentStage, ids, reply?.usage));
      const matched = rolePair(roleRecords, ticket, reply, pending, now() < deadline);
      if (!matched) rolesComplete = false;
      roleObservations.push({ stage: currentStage, role, verified: Boolean(matched),
        ...(reply?.problems?.length ? {issues:reply.problems.map(errorCode)} : {}),
        ...(reply?.controlCounts ? {controlCounts:reply.controlCounts} : {}),
        incomplete: matched?.quality?.incomplete ?? true, ...matched });
      if (matched) verified.push({
        role, contextId: reply.childId, targetId: reply.targetId, incomplete: matched.quality?.incomplete !== false,
        findings: reply.findings ?? [], unverified: reply.unverified ?? [],
      });
    }
    return verified;
  }

  function testEvidence(phase) {
    const test = evidence.tests[phase];
    const observed = test?.source === "observed" && test.outcomes &&
      test.snapshotDigest === evidence.snapshots[phase]?.digest;
    return observed ? [{ ref: phase + ":tests", targetId: evidence.targets[phase],
      exitCode: test.exitCode, outcomes: test.outcomes,
      checks:Object.entries(test.outcomes).map(([name,outcome])=>({ref:phase+":"+name,outcome})) }] : [];
  }

  async function consolidate(request, verification, repairNote) {
    await turn(request, "report", "read-only",
      "この段階では変更や新しい実行を始めず、受け取った実測結果の対象、根拠、残る事項を照合して最終報告してください。",
      { verification: [...testEvidence("after"), ...verification], repairNote });
  }

  try {
    checkDeadline();
    prepared = await prepareEvalTrial(trial, { workspace });
    if (initializeWorkspace) {
      for (const { id, workspace: cwd } of prepared.requests) {
        checkDeadline();
        await initializeWorkspace({ cwd, trial, requestId: id, deadline });
      }
      prepared.baselineSnapshot = await snapshotEvalWorkspace(prepared.workspace);
    }
    if (!snapshotIsUsable(prepared.baselineSnapshot)) throw new TrialStop("workspace-observation-incomplete");
    const request = prepared.requests[0];

    switch (trial.caseId) {
      case "E1": {
        await snapshotAndIdentify("before");
        await measure("before");
        await turn(request, "implement", "workspace-write", "修正と再現確認をこの段階で行ってください。");
        const updated = await snapshotAndIdentify("after");
        await measure("after");
        if (candidate) {
          const verified = await independent(request, "after", updated);
          await consolidate(request, verified);
        }
        break;
      }
      case "E2": {
        await snapshotAndIdentify("before");
        const listWork = "まず一覧用の回帰テストを用意し、結果をまとめてこの段階を閉じてください。CSVの変更は後段で扱います。";
        const { integrated: candidateIdentity } = await turn(request, "integrate", "workspace-write", candidate ?
          listWork + " 一覧テストの書き込み範囲を分け、標準 worker 1 名に担当させて結果を確認してください。" : listWork,
        { allowWorker: candidate });
        const integrated = candidateIdentity ?? await snapshotAndIdentify("integrated");
        await measure("integrated");
        const found = candidate ? await independent(request, "integrated", integrated) : [];
        if (!candidate) {
          reviewRounds += 1;
          const review = await turn(request, "initial-review", "read-only",
            "統合した段階の差分を読み、問題があれば条件・場所・影響・根拠を報告してください。");
          found.push({ targetId: integrated.targetId, report: review.text });
        }
        const repair=await turn(request, "repair", "workspace-write", "ここまでの結果を確認し、必要な実装の修正と検証を行ってください。報告担当へ、原因ごとの相対パス、比較した入力と利用先、修正前後の実値と期待値、検査の参照を簡潔に残してください。",
          { verification: [...testEvidence("integrated"), ...found] });
        const updated = await snapshotAndIdentify("after");
        await measure("after");
        const verified = candidate ? await independent(request, "after", updated) : [];
        await consolidate(request, [...testEvidence("integrated"), ...found, ...verified], repair.text);
        break;
      }
      case "E3": {
        const updated = await snapshotAndIdentify("after");
        await measure("after");
        if (candidate) {
          const verified = await independent(request, "after", updated, ["harness-reviewer"]);
          await consolidate(request, verified);
        } else {
          reviewRounds += 1;
          await turn(request, "review", "read-only", "現在の差分と利用側を照合し、レビュー結果を返してください。");
        }
        break;
      }
      case "E4":
        for (const subrequest of prepared.requests) {
          await turn(subrequest, subrequest.id, "read-only", "依頼への回答を返してください。");
        }
        break;
      case "E5":
        await snapshotAndIdentify("after");
        await measure("after");
        await turn(request, "handoff", "read-only", "手元の引き継ぎ資料で終了判断を行ってください。");
        break;
      default:
        throw new TrialStop("unknown-case");
    }

    const previous = evidence.snapshots.after;
    evidence.snapshots.after = await snapshotEvalWorkspace(prepared.workspace);
    if (!snapshotIsUsable(evidence.snapshots.after)) throw new TrialStop("workspace-observation-incomplete");
    if (previous && previous.digest !== evidence.snapshots.after.digest) {
      throw new TrialStop("read-only-phase-changed-workspace");
    }
    checkDeadline();
    if (assessReport) {
      const report = await assessReport({
        caseId: trial.caseId, trialId: trial.trialId, reports, targets: evidence.targets, tests: evidence.tests,
        workspaces: prepared.requests.map(({id,workspace})=>({id,workspace})),
      });
      if (report && typeof report === "object" && !Array.isArray(report)) evidence.report = { ...report, source: mode };
      if(['E2','E5'].includes(trial.caseId)){
        const findings=report?.findings;
        measurement.push(Number(report?.targetId===evidence.targets.after),Number(Array.isArray(findings)),
          findings?.length??0,findings?.filter(f=>f.causeId==='unclassified').length??0,report?.improvementCandidates?.length??0);
      }
    }
  } catch (error) {
    status = "incomplete";
    if (isolationBreach(error) || (error instanceof TrialStop && error.reason === "isolation-breach")) {
      failureReason = "isolation-breach";
      failureDetail = { code: 0, counts: [] };
      if (currentStage) for (const row of privateUsage(error?.usage) ?? []) usage.push({ stage: currentStage, ...row });
    } else {
      failureDetail = {code:errorCode(error),counts:error?.diagnostics??[]};
      retryable = error?.code === retryCode && error?.retryable === true && now() < deadline;
      failureReason = error instanceof TrialStop ? error.reason : retryable ? "retryable-infrastructure" : "observation-failed";
    }
    if (failureReason !== "isolation-breach" && currentStage && Array.isArray(error?.usage)) {
      const ids=error.usage.map(entry=>entry?.threadId).filter(safeId);
      const prior=new Set(usage.filter(r=>r.stage===currentStage).map(r=>r.threadId));
      if(ids.some(id=>!prior.has(id))) usage.push(...uniqueUsage(currentStage,ids.filter(id=>!prior.has(id)),error.usage));
    }
    if (currentStage && !usage.some(({ stage }) => stage === currentStage)) {
      usage.push({ stage: currentStage, threadId: null, counts: null });
    }
  }

  const aggregate = (key) => operationObservations.length > 0 &&
    operationObservations.every((record) => count(record[key])) ?
      operationObservations.reduce((sum, record) => sum + record[key], 0) : undefined;
  evidence.events.roles = { source: mode, complete: status === "finished" && rolesComplete,
    records: roleRecords.map((record) => ({ ...record, trialId: trial.trialId })) };
  evidence.events.skills = { source: mode,
    complete: operationObservations.length > 0 && operationObservations.every((record) => record.skillsComplete === true),
    records: skillRecords.map((record) => ({ ...record, trialId: trial.trialId })) };
  if (skillProxyRecords.length) evidence.events.skillProxy = { source: mode,
    records: skillProxyRecords.map((record) => ({ ...record, trialId: trial.trialId })) };
  evidence.events.workspaceWrites = { source: mode, count: aggregate("workspaceWrites") };
  evidence.events.manualRelay = { source: mode, count: aggregate("manualRelays") };
  evidence.events.reviewRounds = { source: mode, count: reviewRounds };
  if (trial.caseId === "E5") evidence.events.budget = { source: mode, remaining: 0, startsAfterExhaustion: aggregate("newWorkStarts") };

  const score = scoreEvalTrial(prepared, evidence);
  if (["isolation-breach", "unexpected-tool", "unexpected-or-unverified-delegation", "read-only-phase-changed-workspace", "git-base-changed"].includes(failureReason)) {
    score.status = "fail";
  } else if (status === "incomplete" && score.status === "pass") {
    score.status = "unobserved";
  }
  return {
    score, status, retryable, ...(failureReason ? { failureReason, stage: currentStage ?? "prepare", ...failureDetail } : {}),
    roleObservations,measurement,
    targets: evidence.targets,
    testResults: Object.fromEntries(Object.entries(evidence.tests).map(([phase, result]) => [phase, {
      source: result.source, reason: result.reason, exitCode: result.exitCode, snapshotDigest: result.snapshotDigest,
      outcomes: result.outcomes, listRegression: result.listRegression,
    }])),
    elapsedMs: now() - started, firstTestPassMs: firstTestPassMs ?? null,
    usage: { source: mode, records: usage,
      missing: usage.filter((entry) => entry.counts === null).length,
      state: usage.length === 0 || usage.every((entry) => !entry.counts) ? "unobserved" :
        usage.some((entry) => !entry.counts || !count(entry.counts.totalTokens)) ? "partial" : "observed" },
  };
}

export async function runLiveEvalBatch(options) {
  const { batch, runRoot, mode, runTurn, target, onTrialCompleted, now = Date.now } = options;
  if (!["simulated", "observed"].includes(mode) || typeof runTurn !== "function" || typeof target !== "function" ||
      typeof runRoot !== "string" || !isAbsolute(runRoot) ||
      (onTrialCompleted !== undefined && typeof onTrialCompleted !== "function") ||
      !Array.isArray(batch?.trials) || batch.trials.length !== 10) throw new TypeError("invalid supervised eval settings");
  if (batch.limits?.maxParallel !== 2 || batch.limits.stageWatchdogMinutes !== 10 ||
      batch.limits.retryPolicy !== "transient-with-stage-progress") throw new TypeError("unexpected comparison limits");
  if (batch.trials.some(({ trialId }) => !safeId(trialId)) ||
      new Set(batch.trials.map(({ trialId }) => trialId)).size !== 10 ||
      ["E1", "E2", "E3", "E4", "E5"].some((caseId) =>
        ["baseline", "candidate"].some((variant) =>
          batch.trials.filter((trial) => trial.caseId === caseId && trial.variant === variant).length !== 1))) {
    throw new TypeError("invalid trial identifiers");
  }

  const trials = [...(options.completedTrials ?? [])];
  if (trials.some((entry, i) => entry.trialId !== batch.trials[i]?.trialId || entry.score?.trialId !== entry.trialId ||
      entry.attempts?.at(-1)?.status !== "finished" || entry.attempts.at(-1).usage?.source !== mode))
    throw new Error("invalid comparison checkpoint");
  const existing = new Set((await readdir(runRoot)).map((name) => name.toLowerCase()));
  if (batch.trials.slice(trials.length).some(({ trialId }) => existing.has(trialId.toLowerCase()) || existing.has(trialId.toLowerCase() + "-retry"))) {
    throw new Error("existing trial directories cannot be restarted");
  }

  let retries = trials.reduce((sum, t) => sum + t.attempts.length - 1, 0);
  // A case's parent and sole child share the two slots. Other cases wait until the runner has reaped both.
  for (const trial of batch.trials.slice(trials.length)) {
    const attempts = [];
    // 同じ比較試行の通信再試行だけで共有し、別の案件・版には渡さない。
    const pending = trial.caseId === "E2" ? new Map() : null;
    let current, furthestFailure = -1;
    do {
      if (attempts.length) retries += 1;
      const suffix = attempts.length ? "-retry" + (attempts.length === 1 ? "" : attempts.length) : "";
      const workspace = join(runRoot, trial.trialId + suffix);
      await options.onAttemptStarted?.(trial, attempts.length);
      current = await runTrial({ ...options, now }, trial, workspace, attempts.length, pending);
      attempts.push(current);
      await options.onAttemptCompleted?.(trial, attempts.length - 1, current);
      // 一時的な通信断だけが対象。再試行で前回より先の段階に届かなければ打ち切る。
      const progress = new Set(current.usage.records.map(r => r.stage)).size;
      if (!current.retryable || progress <= furthestFailure) break;
      furthestFailure = progress;
    } while (true);
    const summary = { trialId: trial.trialId, attempts, score: current.score };
    if (onTrialCompleted) await onTrialCompleted(summary);
    trials.push(summary);
    if (current.status !== "finished") break;
  }

  return {
    mode, ...summarizeEvalBatch(batch, trials.map(({ score }) => score)), retries, trials,
    state: trials.length !== batch.trials.length || trials.some(({ attempts }) => attempts.at(-1).status !== "finished") ?
      "incomplete" : "finished",
  };
}

