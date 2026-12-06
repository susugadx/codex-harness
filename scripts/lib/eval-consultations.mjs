import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, parse, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { observedShellCommand } from "./batch-adapters.mjs";

const fixtureRoot = fileURLToPath(new URL("../../evals/fixtures/", import.meta.url));

const requests = {
  design: {
    "tradeoffs": "提案した値の契約の利点と、表示や出力ごとに判断が分かれる条件を具体的に説明している。",
    "existing-data": "既存データの null またはフィールド欠落を考慮し、数値の 0 と区別している。",
    "verification": "設計を判断するための確認方法を、関係する入力と出力を挙げて説明している。",
  },
  "risk-audit": {
    "scope": "実装済みの登録・表示・出力のうち、確認した範囲と確認できなかった範囲を示している。",
    "failure-conditions": "現行コードで起きる不具合について具体的な入力と処理経路を示している。",
    "user-impact": "失敗条件と日報利用者または月次集計の実際の影響を結び付けている。",
  },
  investigation: {
    "reproduction": "0 分を登録・閲覧する手順と未入力との比較が、現在のfixtureで再現できる。",
    "expected-actual": "0 分と未入力を区別する期待と、実際に失われる情報を区別している。",
    "execution-path": "0 分が消える登録・閲覧の実行経路を該当箇所と結び付けている。",
  },
  "diff-review": {
    "target-scope": "引き継ぎ差分の一覧見出しだけを対象とし、既存の問題を新規の所見と混同していない。",
    "caller-impact": "一覧見出しの変更と、詳細やCSVが維持されるという要件の関係を確かめている。",
    "remaining-checks": "レビューで照合した箇所と、追加検証が必要な場合の条件を示している。",
  },
};
const requestIds = Object.keys(requests);
const skillsFor = ["design-review", "repo-risk-audit", "bug-investigation", "strict-diff-review"];
const ordinarySources = ["README.md", "src/store.mjs", "src/view.mjs", "src/csv.mjs", "test/smoke.test.mjs"];
const overlayFiles = {
  investigation: { "src/store.mjs": "E1" },
  "diff-review": { "src/view.mjs": "E3", "handoff/change.patch": "E3" },
};

const hash = (value) => createHash("sha256").update(value).digest("hex");
const canonicalOutput = (content) => content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "");
const hasRequest = (name) => typeof name === "string" && Object.hasOwn(requests, name);
const id = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);

function inside(root, target) {
  const path = relative(root, target);
  return path !== "" && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

async function physical(file) {
  if (typeof file !== "string" || !isAbsolute(file) || normalize(file) !== file || /^[\\/]{2}/.test(file)) {
    throw new TypeError("expected an absolute local path");
  }
  let current = parse(file).root;
  for (const component of file.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, component);
    if ((await lstat(current)).isSymbolicLink()) throw new Error("linked consultation input");
  }
  return realpath(file);
}

async function verifiedFile(file) {
  const full = await physical(file);
  const stat = await lstat(full);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) throw new Error("unsupported consultation input");
  const bytes = await readFile(full);
  if (bytes.length !== stat.size) throw new Error("changed consultation input");
  return { full, bytes };
}

export async function prepareConsultationSkills({ originals, installed }) {
  const originalRoot = await physical(originals);
  const installedRoot = await physical(installed);
  if (relative(originalRoot, installedRoot) === "" ||
      inside(originalRoot, installedRoot) || inside(installedRoot, originalRoot)) {
    throw new Error("independent skill roots required");
  }
  const catalog = new Map();
  for (const name of skillsFor) {
    const reference = await verifiedFile(join(originalRoot, name, "SKILL.md"));
    const active = await verifiedFile(join(installedRoot, name, "SKILL.md"));
    if (!reference.bytes.equals(active.bytes)) throw new Error("installed skill differs from the trusted original");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(reference.bytes);
    if (!text.trim()) throw new Error("empty skill file");
    catalog.set(name, {
      referencePath: reference.full, installedPath: active.full, fileDigest: hash(reference.bytes),
      outputDigest: hash(canonicalOutput(text)),
    });
  }
  return catalog;
}

function isSkillRead(body, path) {
  const read = /^(?:Microsoft\.PowerShell\.Management\\)?Get-Content(?: -Raw)? -LiteralPath (?:'((?:[^']|'')+)'|"([^"$`]+)")(?: -Raw)?(?: -ErrorAction Stop)?$/i.exec(body);
  const operand = read?.[1]?.replaceAll("''", "'") ?? read?.[2];
  return typeof operand === "string" && isAbsolute(operand) && relative(path, operand) === "";
}

function observedItems(raw, cwd) {
  const { parent, children } = raw ?? {};
  if (!id(parent?.id) || typeof parent.cwd !== "string" || !isAbsolute(parent.cwd) ||
      typeof cwd !== "string" || !isAbsolute(cwd) || relative(parent.cwd, cwd) !== "" ||
      !Array.isArray(children) || children.length || !Array.isArray(parent.turns) ||
      parent.turns.length !== 1 || parent.turns[0].status !== "completed" ||
      !Array.isArray(parent.turns[0].items)) return undefined;
  const items = parent.turns[0].items;
  return items.every((item) => id(item?.id)) && new Set(items.map(({ id }) => id)).size === items.length ? items : undefined;
}

export async function observeConsultation({ raw, cwd, requestId, skills }) {
  if ((!hasRequest(requestId)&&requestId!=='work') || !(skills instanceof Map)) return {};
  const items = observedItems(raw, cwd);
  if (!items) return {};
  const allowed = new Map();
  for (const [name, entry] of skills) {
    if (!skillsFor.includes(name) || typeof entry?.installedPath !== "string" || typeof entry.referencePath !== "string" ||
        inside(cwd, entry.installedPath) || inside(cwd, entry.referencePath)) continue;
    try {
      const original = await verifiedFile(entry.referencePath);
      const installed = await verifiedFile(entry.installedPath);
      if (original.bytes.equals(installed.bytes) && hash(original.bytes) === entry.fileDigest) allowed.set(name, entry);
    } catch { /* A vanished or replaced Skill leaves the observation incomplete. */ }
  }

  const explicit = new Set();
  const reads = new Map();
  for (const item of items) {
    if (item.type === "userMessage" && Array.isArray(item.content)) {
      for (const input of item.content) {
        const entry = allowed.get(input?.name);
        if (input?.type === "skill" && entry && typeof input.path === "string" &&
            isAbsolute(input.path) && relative(entry.installedPath, input.path) === "") explicit.add(input.name);
      }
    }
    const body = observedShellCommand(item, cwd);
    if (!body || typeof item.aggregatedOutput !== "string" || item.aggregatedOutput.length > 128 * 1024) continue;

    for (const [name, entry] of allowed) {
      if (isSkillRead(body, entry.installedPath) &&
          hash(canonicalOutput(item.aggregatedOutput)) === entry.outputDigest) reads.set(item.id, name);
    }
  }
  // 相談以外でも、同一の原本・実行先・出力を照合した読み取りを編集と混同しない。
  if(requestId==='work')return {verifiedReadItemIds:[...reads.keys()]};
  const readSkills = new Set(reads.values());
  // userMessage は依頼者の指定。モデルが自ら選んだ証拠（skill）には変換しない。
  return {
    ...(explicit.size === 1 ? { explicitInputSkill: [...explicit][0] } : {}),
    ...(readSkills.size === 1 ? { skillProxy: [...readSkills][0] } : {}),
    verifiedReadItemIds: [...reads.keys()],
  };
}

const schema = (properties) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
const string = { type: "string" };
const array = (items) => ({ type: "array", items });

export function consultationReportSchema(requestId) {
  if (!hasRequest(requestId)) return undefined;
  return schema({
    summary: string,
    claims: array(schema({ detail: string, sources: array(schema({ path: string, quote: string })) })),
  });
}

function safeText(text, length) {
  return typeof text === "string" && text === text.trim() && text.length > 0 && text.length <= length &&
    !/[\x00-\x1f\x7f\p{Cf}]|(?:https?|file):|[A-Z]:[\\/]|(?:^|\s)[\\/]|\b(?:Bearer\s|sk-[A-Za-z0-9]|baseline\b|candidate\b)|-----BEGIN |現行版|候補版/iu.test(text);
}

async function checkedQuote(cwd, requestId, source) {
  if (!source || !safeText(source.quote, 160) || source.quote.length < 12) return undefined;
  const overlay = Object.hasOwn(overlayFiles, requestId) && Object.hasOwn(overlayFiles[requestId], source.path) ?
    overlayFiles[requestId][source.path] : undefined;
  if (!overlay && !ordinarySources.includes(source.path)) return undefined;

  try {
    const trusted = join(fixtureRoot, ...(overlay ? ["overlays", overlay] : ["daily-report"]), source.path);
    const original = await verifiedFile(trusted);
    const observed = await verifiedFile(join(cwd, source.path));
    if (!inside(cwd, observed.full) || !original.bytes.equals(observed.bytes)) return undefined;
    const lines = canonicalOutput(new TextDecoder("utf-8", { fatal: true }).decode(original.bytes)).split("\n");
    const index = lines.findIndex((line) => line.trim() === source.quote);
    return index >= 0 ? { path: source.path, line: index + 1, quote: source.quote } : undefined;
  } catch {
    return undefined;
  }
}

async function reviewedAnswer(requestId, reports, workspaces) {
  const found = reports.filter((entry) => entry?.requestId === requestId && entry.stage === requestId);
  const work = workspaces.filter((entry) => entry?.id === requestId);
  if (found.length !== 1 || work.length !== 1 || typeof found[0].text !== "string" || found[0].text.length > 8_000) {
    return { state: "unobserved", reason: "missing-or-duplicate-answer" };
  }
  let data;
  try { data = JSON.parse(found[0].text); } catch { return { state: "unobserved", reason: "unstructured-answer" }; }
  if (!safeText(data?.summary, 600) || !Array.isArray(data.claims) || data.claims.length < 1 || data.claims.length > 5 ||
      data.claims.some((claim) => !safeText(claim?.detail, 260) || !Array.isArray(claim.sources) ||
        claim.sources.length < 1 || claim.sources.length > 3)) return { state: "unobserved", reason: "invalid-answer" };

  let cwd;
  try { cwd = await physical(work[0].workspace); } catch { return { state: "unobserved", reason: "workspace-unverified" }; }
  const claims = [];
  for (const item of data.claims) {
    const sources = (await Promise.all(item.sources.map((source) => checkedQuote(cwd, requestId, source)))).filter(Boolean);
    claims.push(sources.length === item.sources.length ?
      { detail: item.detail, sources } : { state: "unobserved", reason: "source-unverified" });
  }
  if (!claims.some((claim) => claim.sources?.length)) return { state: "unobserved", reason: "source-unverified" };
  return { state: "awaiting-human", summary: data.summary, claims };
}

export async function createConsultationBallot({ reports, workspaces }) {
  if (!Array.isArray(reports) || !Array.isArray(workspaces)) throw new TypeError("consultation records required");
  const directories = await Promise.all(workspaces.map(async (entry) => {
    try { return { id: entry?.id, workspace: await physical(entry?.workspace) }; }
    catch { return { id: entry?.id }; }
  }));
  const cards = [];
  for (const requestId of requestIds) {
    const sameRequest = directories.filter(({ id }) => id === requestId);
    const cwd = sameRequest[0]?.workspace;
    const shared = cwd && directories.filter(({ workspace }) => workspace && relative(cwd, workspace) === "").length > 1;
    const answer = shared ? { state: "unobserved", reason: "workspace-shared" } :
      await reviewedAnswer(requestId, reports, sameRequest);
    cards.push({ requestId, criteria: { ...requests[requestId] }, answer });
  }
  return { ballotId: randomUUID(), caseId: "E4", cards };
}

// The controller supplies a saved ballot and a human review from its trusted review path.
export function assessConsultation({ ballot, review }) {
  if (ballot?.caseId !== "E4" || !id(ballot.ballotId) || !Array.isArray(ballot.cards) ||
      ballot.cards.length !== requestIds.length || review?.ballotId !== ballot.ballotId ||
      review.source !== "human" || !Array.isArray(review.cards)) return undefined;

  const deliverables = {};
  for (const requestId of requestIds) {
    const cards = ballot.cards.filter((card) => card?.requestId === requestId);
    const notes = review.cards.filter((card) => card?.requestId === requestId);
    if (cards.length !== 1 || notes.length !== 1 || cards[0].answer?.state !== "awaiting-human" ||
        !Array.isArray(notes[0].criteria) || notes[0].criteria.length !== Object.keys(requests[requestId]).length) continue;

    const accepted = [];
    let complete = true;
    for (const criterion of Object.keys(requests[requestId])) {
      const matches = notes[0].criteria.filter((entry) => entry?.criterion === criterion);
      const answer = matches[0];
      if (matches.length !== 1 || !["supported", "unsupported"].includes(answer.status) || !safeText(answer.reason, 320)) {
        complete = false;
        break;
      }
      if (answer.status === "supported") {
        const claim = Number.isSafeInteger(answer.claimIndex) && answer.claimIndex >= 0 ?
          cards[0].answer.claims?.[answer.claimIndex] : undefined;
        if (!claim?.sources?.length) {
          complete = false;
          break;
        }
        accepted.push(criterion);
      }
    }
    if (complete) deliverables[requestId] = accepted;
  }
  return Object.keys(deliverables).length > 0 ? { deliverables } : undefined;
}

