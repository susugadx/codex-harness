import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createEvalBatch, prepareEvalTrial, snapshotEvalWorkspace } from "../scripts/lib/eval-cases.mjs";
import {
  assessConsultation, consultationReportSchema, createConsultationBallot,
  observeConsultation, prepareConsultationSkills,
} from "../scripts/lib/eval-consultations.mjs";

const names = ["design-review", "repo-risk-audit", "bug-investigation", "strict-diff-review"];

async function root(t) {
  // Windows CI の TEMP は 8.3 形式の場合がある。試験の起動元も実際の lab と同じ実パスを使う。
  const path = await mkdtemp(join(await realpath(tmpdir()), "相談 E4 "));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function skillFiles(t) {
  const dir = await root(t);
  const originals = join(dir, "originals");
  const installed = join(dir, "installed");
  const cwd = join(dir, "workspace");
  await mkdir(cwd);
  for (const base of [originals, installed]) {
    for (const name of names) {
      const folder = join(base, name);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "SKILL.md"), ["---", "name: " + name, "---", "確認する根拠を実際の利用箇所から確かめる。", ""].join("\r\n"));
    }
  }
  return { cwd, originals, installed, skills: await prepareConsultationSkills({ originals, installed }) };
}

function thread(cwd, items) {
  return { parent: { id: "parent", cwd, turns: [{ status: "completed", items }] }, children: [] };
}

function readCommand(cwd, path, text, extra = {}) {
  return { type: "commandExecution", id: "read-1", source: "agent", cwd, command: "Get-Content -Raw -LiteralPath '" + path + "'",
    status: "completed", exitCode: 0, aggregatedOutput: text, ...extra };
}

test("明示した利用者入力と、信頼済みSkillの実読取りを区別する", async (t) => {
  const { cwd, installed, skills } = await skillFiles(t);
  const file = join(installed, "design-review", "SKILL.md");
  const text = await readFile(file, "utf8");
  const user = { type: "userMessage", id: "user", content: [{ type: "skill", name: "design-review", path: file }] };
  const answer = { type: "agentMessage", id: "final", text: "design-review を起動して読みました" };

  const explicit = await observeConsultation({ raw: thread(cwd, [user, answer]), cwd, requestId: "design", skills });
  assert.deepEqual(explicit, { explicitInputSkill: "design-review", verifiedReadItemIds: [] });
  assert.equal(explicit.skill, undefined);
  assert.equal(explicit.skillsComplete, undefined);

  const actualRead = readCommand(cwd, file, text.replace(/\r\n/g, "\n"));
  const read = await observeConsultation({ raw: thread(cwd, [answer, actualRead]), cwd, requestId: "design", skills });
  assert.deepEqual(read, { skillProxy: "design-review", verifiedReadItemIds: ["read-1"] });
  assert.equal(read.explicitInputSkill, undefined);
  assert.equal(read.skill, undefined);
});

test("テキストの自己申告、別のSkillファイル、コマンド失敗、別のコンテキストをproxyへ昇格させない", async (t) => {
  const { cwd, installed, originals, skills } = await skillFiles(t);
  const file = join(installed, "design-review", "SKILL.md");
  const text = await readFile(file, "utf8");
  const local = join(cwd, "SKILL.md");
  await cp(file, local);
  for (const item of [
    { type: "agentMessage", id: "answer", text },
    { type: "skillSelected", id: "unknown-type", skill: "design-review" },
    readCommand(cwd, local, text),
    readCommand(cwd, file, text, { status: "failed", exitCode: 1 }),
    readCommand(cwd, file, text, { source: "userShell" }),
    readCommand(cwd, file, text.slice(0, -14)),
    readCommand(cwd, file, text, { command: "Get-Content -Raw -LiteralPath '" + file + "'; Write-Output 'extra'" }),
  ]) {
    const observed = await observeConsultation({ raw: thread(cwd, [item]), cwd, requestId: "design", skills });
    assert.equal(observed.skillProxy, undefined);
    assert.deepEqual(observed.verifiedReadItemIds, []);
  }

  const emptyThread = thread(cwd, [readCommand(cwd, file, text)]);
  emptyThread.parent.turns[0].status = "failed";
  assert.deepEqual(await observeConsultation({ raw: emptyThread, cwd, requestId: "design", skills }), {});

  const replacement = join(originals, "design-review", "SKILL.md");
  await writeFile(file, text + "変更");
  await assert.rejects(prepareConsultationSkills({ originals, installed }), /differs from the trusted original/);
  await writeFile(replacement, text + "変更");
  const stale = await observeConsultation({ raw: thread(cwd, [readCommand(cwd, file, text + "変更")]),
    cwd, requestId: "design", skills });
  assert.equal(stale.skillProxy, undefined);
});

test("標準の相談経路は照合済みSkill読取りと編集0件を同時に確認する", async (t) => {
  const { observeBatchTurn } = await import("../scripts/lib/run-batch.mjs");
  const { cwd, installed } = await skillFiles(t);
  const file = join(installed, "design-review", "SKILL.md");
  const originalRoot = fileURLToPath(new URL("../skills/", import.meta.url));
  for (const name of names) await cp(join(originalRoot, name, "SKILL.md"), join(installed, name, "SKILL.md"));
  const catalog = await prepareConsultationSkills({ originals: originalRoot, installed });
  const read = readCommand(cwd, file, await readFile(file, "utf8"));
  const before = await snapshotEvalWorkspace(cwd);
  const sandbox = "read-only";
  const launch = { cwd, sandbox, parentThreadId: "parent", childThreadIds: [] };
  const raw = items => ({ ...thread(cwd, items), execution: launch });
  const input = { cwd, requestId: "design", stage: "design", sandbox, before,
    after: await snapshotEvalWorkspace(cwd), raw: raw([read]) };
  const measured = await observeBatchTurn(input, catalog);
  assert.equal(measured.workspaceWrites, 0);
  assert.equal(measured.skillProxy, "design-review");
  const user = { type: "userMessage", id: "user", content: [{ type: "skill", name: "design-review", path: file }] };
  const instructed = await observeBatchTurn({ ...input, raw: raw([user]) }, catalog);
  assert.equal(instructed.explicitInputSkill, "design-review");
  assert.equal(instructed.skill, undefined);
  assert.equal(instructed.skillProxy, undefined);
  for(const stage of ['review','handoff']){
    const work=await observeBatchTurn({...input,requestId:'work',stage},catalog);
    assert.equal(work.workspaceWrites,0);
    assert.equal(work.skillProxy,undefined);
    if(stage==='handoff')assert.equal(work.newWorkStarts,0);
    const altered=await observeBatchTurn({...input,requestId:'work',stage,raw:raw([{...read,aggregatedOutput:'other'}])},catalog);
    assert.equal(altered.workspaceWrites,undefined);
  }
  assert.equal(measured.skill, undefined);
  const unknown = { ...read, id: "second", command: "unknown-command", aggregatedOutput: "" };
  const partial = await observeBatchTurn({ ...input, raw: raw([read, unknown]) }, catalog);
  assert.equal(partial.workspaceWrites, undefined);
  assert.equal(partial.skillProxy, "design-review");
  const missing = await observeBatchTurn({ ...input, raw: thread(cwd, [read]) }, catalog);
  assert.equal(missing.workspaceWrites, undefined);
  assert.equal(missing.skillProxy, undefined);
  await writeFile(join(cwd, "unexpected.txt"), "changed");
  const drifted = await observeBatchTurn({ ...input, after: await snapshotEvalWorkspace(cwd) }, catalog);
  assert.equal(drifted.workspaceWrites, undefined);
  assert.equal(drifted.skillProxy, "design-review");
});

test("異なるSkillを複数読んだ場合は単一の選択を推定しない", async (t) => {
  const { cwd, installed, skills } = await skillFiles(t);
  const files = names.slice(0, 2).map((name) => join(installed, name, "SKILL.md"));
  const items = await Promise.all(files.map(async (file, index) =>
    readCommand(cwd, file, await readFile(file, "utf8"), { id: "read-" + index })));
  const answer = await observeConsultation({ raw: thread(cwd, items), cwd, requestId: "design", skills });
  assert.equal(answer.skillProxy, undefined);
  assert.deepEqual(answer.verifiedReadItemIds, ["read-0", "read-1"]);
});

async function exercise(t) {
  const directory = await root(t);
  const batch = createEvalBatch({ batchId: "consultations", comparison: {
    cliVersion: "simulated", model: "simulated", reasoningEffort: "simulated", fixtureVersion: "synthetic", tools: [],
  } });
  const trial = batch.trials.find(({ caseId, variant }) => caseId === "E4" && variant === "candidate");
  const fixture = await prepareEvalTrial(trial, { workspace: join(directory, trial.trialId) });
  const anchors = {
    design: ["src/store.mjs", "const minutes = Number(rawMinutes);"],
    "risk-audit": ["src/csv.mjs", 'const rows = reports.map(({ id, minutes }) => '],
    investigation: ["src/store.mjs", "return minutes || null;"],
    "diff-review": ["handoff/change.patch", "+    minutesHeader:"],
  };
  const reports = [];
  for (const { id, workspace } of fixture.requests) {
    const [path, prefix] = anchors[id];
    const content = (await readFile(join(workspace, path), "utf8")).split(/\r?\n/);
    const quote = content.map((line) => line.trim()).find((line) => line.startsWith(prefix));
    assert.ok(quote);
    const text = JSON.stringify({
      summary: "参照した処理の挙動と、自分が確認した範囲を回答します。",
      claims: [{ detail: "このコードが入力された作業時間の扱いを決めるため、依頼の条件と照合しました。", sources: [{ path, quote }] }],
    });
    reports.push({ requestId: id, stage: id, text });
  }
  return { reports, workspaces: fixture.requests, trialId: trial.trialId };
}

function humanReview(ballot) {
  return { ballotId: ballot.ballotId, source: "human", cards: ballot.cards.map(({ requestId, criteria }) => ({
    requestId, criteria: Object.keys(criteria).map((criterion) => ({
      criterion, claimIndex: 0, status: "supported", reason: "回答の主張と引用箇所を、依頼内容と照合して確認した。",
    })),
  })) };
}

test("四つの独立依頼から無記名の根拠付き採点票を作り、人の判定前は合格にしない", async (t) => {
  const { reports, workspaces, trialId } = await exercise(t);
  const ballot = await createConsultationBallot({ reports, workspaces });
  assert.equal(ballot.caseId, "E4");
  assert.equal(ballot.cards.length, 4);
  assert.ok(ballot.cards.every(({ answer }) => answer.state === "awaiting-human" &&
    answer.claims.every(({ sources }) => sources.length > 0 && sources.every(({ line }) => Number.isSafeInteger(line)))));
  assert.ok(!JSON.stringify(ballot).includes(trialId));
  for (const { workspace } of workspaces) assert.ok(!JSON.stringify(ballot).includes(workspace));
  assert.equal(assessConsultation({ ballot }), undefined);

  const review = humanReview(ballot);
  const expected = JSON.parse(await readFile(fileURLToPath(new URL("../evals/cases/rubrics.json", import.meta.url)), "utf8"));
  assert.deepEqual(assessConsultation({ ballot, review }), { deliverables: expected.E4.deliverables });
  assert.equal(assessConsultation({ ballot, review: { ...review, source: "self-reported" } }), undefined);
  assert.equal(assessConsultation({ ballot, review: { ...review, ballotId: "different" } }), undefined);
});

test("根拠なし・自然文のみ・改変fixtureを欠測にし、人が否定した項目を合格にしない", async (t) => {
  const { reports, workspaces } = await exercise(t);
  reports[0].text = "自然文でそれらしい回答だけを返します。";
  const shown = JSON.parse(reports[1].text);
  shown.claims[0].sources[0].quote = "model tried to assert a source not present in the fixture";
  reports[1].text = JSON.stringify(shown);
  const changed = workspaces.find(({ id }) => id === "investigation").workspace;
  const filename = join(changed, "src", "store.mjs");
  await writeFile(filename, (await readFile(filename, "utf8")) + "\n// スコープ外で変えた状態\n");

  const ballot = await createConsultationBallot({ reports, workspaces });
  assert.deepEqual(ballot.cards.map(({ answer }) => answer.reason), [
    "unstructured-answer", "source-unverified", "source-unverified", undefined,
  ]);
  assert.ok(!JSON.stringify(ballot).includes("自然文でそれらしい"));
  const review = humanReview(ballot);
  const reviewCriteria = review.cards.find(({ requestId }) => requestId === "diff-review").criteria;
  reviewCriteria[0].status = "unsupported";
  assert.deepEqual(assessConsultation({ ballot, review }), {
    deliverables: { "diff-review": ["caller-impact", "remaining-checks"] },
  });
  reviewCriteria[1].claimIndex = 99;
  assert.equal(assessConsultation({ ballot, review }), undefined);
});

test("回答に含まれた比較群の情報と、二つの依頼で共用した作業先を匿名票に採用しない", async (t) => {
  const { reports, workspaces } = await exercise(t);
  const report = JSON.parse(reports[0].text);
  report.summary = "候補版の回答として出します。";
  reports[0].text = JSON.stringify(report);
  workspaces[2].workspace = workspaces[1].workspace;

  const ballot = await createConsultationBallot({ reports, workspaces });
  assert.deepEqual(ballot.cards.map(({ answer }) => answer.reason), [
    "invalid-answer", "workspace-shared", "workspace-shared", undefined,
  ]);
  assert.ok(!JSON.stringify(ballot).includes("候補版の回答"));
});

test("モデル向けschemaは根拠の形式を指定し、各依頼の正解や採点項目を含めない", () => {
  const value = consultationReportSchema("design");
  assert.equal(value.type, "object");
  assert.deepEqual(value.required, ["summary", "claims"]);
  assert.deepEqual(value, consultationReportSchema("diff-review"));
  assert.equal(consultationReportSchema("unknown"), undefined);
  assert.ok(!JSON.stringify(value).includes("tradeoffs"));
  assert.ok(!JSON.stringify(value).includes("design-review"));
});
