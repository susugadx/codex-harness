import test from 'node:test';
import assert from 'node:assert/strict';
import { finish, newWork, reserve, settle } from '../scripts/lib/work.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import type { NewLedger } from '../scripts/lib/work.mjs';
import { ledgerRecord, type CheckRole } from '../scripts/lib/work-trials.mjs';
import type { EvidenceInput } from '../scripts/lib/review-checks.mjs';
import type { Finding } from '../scripts/lib/review-sources.mjs';
import { type CompletedRole, completedRole, externalReviews } from './helpers/review-input.mts';

const ready = '技術完了・受け入れ待ち';
const blocked = '未完了・判断待ち';
const zeroCounts = { 'harness-qa': 0, 'harness-reviewer': 0, 'local-review': 0, 'cloud-review': 0 };
const head = 'a'.repeat(40);
const oldHead = 'b'.repeat(40);

type Clean = ReturnType<typeof externalReviews>;
interface ExternalFinding { severity: Finding['severity']; cause: string }
interface TeamFinding { severity: 'major' | 'minor'; cause: string; location: string; condition: string }
type Report<T> = Omit<T, 'count' | 'findings'> & { count: number; findings: ExternalFinding[] };
type Reply = Omit<CompletedRole<CheckRole>, 'count' | 'findings'> & { count: number; findings: TeamFinding[] };
interface Evidence {
  work: NewLedger; targetId: string; roles: Reply[]; requiredTests: ['daily'];
  tests: [{ source: 'process'; name: 'daily'; targetId: string; exit: 0; count: 1 }];
  reviews: Omit<Clean, 'local' | 'cloud' | 'previous'> & {
    local: Report<Clean['local']>; cloud: Report<Clean['cloud']>; previous: Finding[];
  };
  findingDispositions: Decision[];
}

interface Verification { verifiedTargetId?: string; verifiedHead?: string }
interface Rationale extends Verification {
  finding: Finding; action: 'defer' | 'refute' | 'accept' | 'duplicate' | 'fix';
  status: 'non-blocking' | 'fixed'; requirement: string; condition: string;
  impact: string; evidence: string; decidedBy: string;
  remainingImpact?: string; duplicateOf?: Finding;
}
interface Confirmation {
  decision: Rationale; attemptId: string; agent: string; confirmed: true; evidence: string;
  originalDecision?: Rationale;
}
interface Decision extends Rationale { confirmation?: Confirmation }

function reviewed(input: EvidenceInput) {
  const result = finish(input);
  const { findingSummary } = result;
  assert.ok(findingSummary?.outcome);
  return { ...result, findingSummary };
}

function addRole(input: Evidence, role: CheckRole, attemptId: string, task?: string): Reply {
  const reply = completedRole(input, role, attemptId, 'raw-' + attemptId, task);
  input.roles.push(reply);
  return reply;
}

function fixture(targetId = sha256('current'), prHead = head) {
  const work = newWork('finish-d', { reviewMode: 'four-source' }, 0);
  const input: Evidence = {
    work, targetId, roles: [], requiredTests: ['daily'],
    tests: [{ source: 'process', name: 'daily', targetId, exit: 0, count: 1 }],
    reviews: externalReviews({ workId: work.workId, targetId, head: prHead,
      localRef: 'raw-local-' + targetId, cloudRef: 'raw-cloud-' + prHead,
      mappingEvidence: 'target-to-head', ciEvidence: 'required-ci' }),
    findingDispositions: []
  };
  addRole(input, 'harness-qa', 'qa');
  addRole(input, 'harness-reviewer', 'independent');
  return input;
}

function addFinding(reply: Evidence['reviews']['local' | 'cloud'], cause: string, severity: ExternalFinding['severity'] = 'P2') {
  reply.count = reply.findings.push({ severity, cause });
}

function addTeamFinding(reply: Reply, cause: string, severity: TeamFinding['severity']) {
  reply.count = reply.findings.push({ severity, cause, location: 'src/view', condition: 'Release input changes' });
}

type Disposition =
  | [action: 'defer' | 'refute', fields?: Verification]
  | [action: 'accept', fields: Verification & { remainingImpact: string }]
  | [action: 'duplicate', fields: Verification & { duplicateOf: Finding }]
  | [action: 'fix', fields: { status: 'fixed'; verifiedTargetId: string; verifiedHead?: string }];

function decision(finding: Finding, ...[action, fields]: Disposition): Decision {
  return {
    finding, action, status: 'non-blocking', requirement: 'Preserve the release checks',
    condition: 'The supported entry point was verified', impact: 'Impact is limited to optional diagnostics',
    evidence: 'work record case 1', decidedBy: 'parent', ...fields
  };
}

function confirm(record: Decision, reviewer: Reply, original?: Decision): asserts record is Decision & { confirmation: Confirmation } {
  const { confirmation, ...current } = record;
  record.confirmation = {
    decision: structuredClone(current), attemptId: reviewer.attemptId, agent: reviewer.agent,
    confirmed: true, evidence: 'independent follow-up'
  };
  if (original) {
    const { confirmation: previousConfirmation, ...previous } = original;
    record.confirmation.originalDecision = structuredClone(previous);
  }
}

test('QA の回答を原文の順序と原因で正式な処置につなぐ', () => {
  const input = fixture();
  const [qa] = input.roles;
  const originalFinding: TeamFinding = {
    severity: 'minor', location: 'src/import', condition: '終了済み画面を再読込する',
    cause: '一覧の表示条件が詳細画面と異なる'
  };
  qa.count = 1;
  qa.findings = [originalFinding];
  const pending = reviewed(input);
  const [finding] = pending.findingSummary.unresolved;
  assert.deepEqual(finding, {
    ...originalFinding, source: 'harness-qa', workId: input.work.workId,
    attemptId: qa.attemptId, targetId: input.targetId, rawRef: qa.rawRef, number: 1
  });
  assert.equal(pending.status, blocked);
  input.findingDispositions = [decision(finding, 'defer')];
  assert.equal(reviewed(input).findingSummary.outcome, 'justified');

  const { cause, ...partial } = originalFinding;
  for (const fields of [{ findings: [partial] }, { count: 0 }, { incomplete: true }, { rawRef: undefined }]) {
    const roles = [{ ...qa, ...fields }, input.roles[1]];
    const { status, findingSummary } = reviewed({ ...input, roles });
    assert.equal(status, blocked);
    assert.equal(findingSummary.bySource['harness-qa'], null);
  }
});

test('最新の4検査がゼロ件でも、処置一覧は明示する', () => {
  const input = fixture();
  const result = reviewed(input);
  assert.equal(result.status, ready);
  assert.deepEqual(result.problems, []);
  assert.equal(result.findingSummary.outcome, 'zero');
  assert.equal(result.findingSummary.total, 0);
  assert.deepEqual(result.findingSummary.bySource, zeroCounts);
  assert.deepEqual(result.findingSummary.unresolved, []);

  const { findingDispositions, ...missing } = input;
  assert.equal(finish(missing).status, blocked);
});

test('V76: ローカルの P2 三件の根拠と独立確認を検証し、呼び出し元の入力を保つ', () => {
  const input = fixture();
  const causes = ['optional-diagnostic', 'stale-assumption', 'future-coverage'];
  for (const cause of causes) addFinding(input.reviews.local, cause);
  const { findingSummary } = reviewed(input);
  const findings = findingSummary.items.map(item => item.finding);
  assert.deepEqual(findings, causes.map((cause, index) => ({
    source: 'local-review', workId: input.work.workId, targetId: input.targetId,
    rawRef: input.reviews.local.rawRef, number: index + 1, severity: 'P2', cause
  })));
  assert.deepEqual(findingSummary.unresolved, findings);

  input.findingDispositions = findings.map((finding, index) => decision(finding, index === 1 ? 'refute' : 'defer'));
  assert.equal(finish(input).status, blocked);
  for (const record of input.findingDispositions) confirm(record, input.roles[1]);
  const snapshot = structuredClone(input);
  const result = reviewed(input);
  assert.equal(result.status, ready);
  const { total, nonBlocking, deferred, accepted, bySource, outcome, unresolved } = result.findingSummary;
  assert.deepEqual({ total, nonBlocking, deferred, accepted }, { total: 3, nonBlocking: 3, deferred: 2, accepted: 0 });
  assert.deepEqual(bySource, { ...zeroCounts, 'local-review': 3 });
  assert.equal(outcome, 'justified');
  assert.deepEqual(unresolved, []);
  assert.deepEqual(input, snapshot);
});

test('検査の原文・件数・実行条件の不足は、それぞれの検査で保留する', async t => {
  const local = 'local-review';
  const cloud = 'cloud-review';
  const qa = 'harness-qa';
  type DamagedReport = {
    reviews: { local?: { fullInput: boolean; complete: boolean; effort: string; count: number }; cloud: { head: string; readOk: boolean; settingRef?: string; count: number } };
    roles: Reply[];
  };
  const cases: [string, (e: DamagedReport) => void, keyof typeof zeroCounts, string][] = [
    ['ローカル原文なし', e => { delete e.reviews.local; }, local, '最新対象の証拠なし'],
    ['Cloud 原文が読めない', e => { e.reviews.cloud.readOk = false; }, cloud, '最新対象の証拠なし'],
    ['QA 応答なし', e => e.roles.shift(), qa, '有効な独立証拠なし'],
    ['ローカルの入力が一部', e => { assert.ok(e.reviews.local); e.reviews.local.fullInput = false; }, local, '検査未完了または実行条件不足'],
    ['ローカルの影響調査が未完了', e => { assert.ok(e.reviews.local); e.reviews.local.complete = false; }, local, '検査未完了または実行条件不足'],
    ['ローカルの強度違い', e => { assert.ok(e.reviews.local); e.reviews.local.effort = 'medium'; }, local, '検査未完了または実行条件不足'],
    ['Cloud の HEAD が古い', e => { e.reviews.cloud.head = oldHead; }, cloud, '最新対象の証拠なし'],
    ['Cloud の設定証拠なし', e => { delete e.reviews.cloud.settingRef; }, cloud, '検査未完了または実行条件不足'],
    ['QA 件数不一致', e => { e.roles[0].count = 1; }, qa, '所見件数不一致または必須項目不足'],
    ['ローカル件数不一致', e => { assert.ok(e.reviews.local); e.reviews.local.count = 1; }, local, '所見件数不一致または必須項目不足'],
    ['Cloud 件数不一致', e => { e.reviews.cloud.count = 1; }, cloud, '所見件数不一致または必須項目不足']
  ];
  for (const [name, change, source, reason] of cases) await t.test(name, () => {
    const input = fixture();
    change(input);
    const result = reviewed(input);
    assert.equal(result.status, blocked);
    assert.ok(result.problems.includes(source + ' の' + reason), JSON.stringify(result.problems));
    assert.equal(result.findingSummary.outcome, 'blocked');
    assert.equal(result.findingSummary.bySource[source], null);
  });
});

test('原文が揃っていても HEAD の対応・CI・未回収の担当を照合する', async t => {
  const mapping = '検証対象と最新 HEAD の対応不足';
  const ci = '最新 HEAD の必須 CI 未確認';
  type DamagedMapping = {
    work: NewLedger; reviews: { mapping?: Clean['mapping']; ci: { passed: boolean; head: string } };
  };
  const cases: [string, (e: DamagedMapping) => void, string][] = [
    ['対応なし', e => { delete e.reviews.mapping; }, mapping],
    ['別の検証対象との対応', e => { assert.ok(e.reviews.mapping); e.reviews.mapping.targetId = sha256('another target'); }, mapping],
    ['別 HEAD との対応', e => { assert.ok(e.reviews.mapping); e.reviews.mapping.head = oldHead; }, mapping],
    ['CI 失敗', e => { e.reviews.ci.passed = false; }, ci],
    ['別 HEAD の CI', e => { e.reviews.ci.head = oldHead; }, ci],
    ['担当が未回収', e => reserve(e.work, { id: 'pending', agent: 'reader', role: 'explorer' }, 3), '未回収の担当あり']
  ];
  assert.deepEqual(finish(fixture()).problems, []);
  for (const [name, change, reason] of cases) await t.test(name, () => {
    const input = fixture();
    change(input);
    const result = reviewed(input);
    assert.equal(result.status, blocked);
    assert.ok(result.problems.includes(reason), JSON.stringify(result.problems));
    assert.equal(result.findingSummary.outcome, 'blocked');
    assert.deepEqual(result.findingSummary.bySource, zeroCounts);
  });
});

test('別経路の重複を同原因へ直接結び、参照先の処置を変更したら追補を取り直す', () => {
  const input = fixture();
  addTeamFinding(input.roles[0], 'gate-gap', 'minor');
  addFinding(input.reviews.cloud, 'gate-gap', 'P2');
  const { items } = reviewed(input).findingSummary;
  const qa = items.find(({ finding }) => finding.source === 'harness-qa')?.finding;
  const cloud = items.find(({ finding }) => finding.source === 'cloud-review')?.finding;
  assert.ok(qa && cloud);
  assert.equal(qa.attemptId, input.roles[0].attemptId);
  assert.equal(cloud.head, head);
  const original = decision(qa, 'refute');
  const duplicate = decision(cloud, 'duplicate', { duplicateOf: qa });
  input.findingDispositions = [original, duplicate];
  confirm(duplicate, input.roles[1], original);
  assert.equal(finish(input).status, ready);

  original.evidence = 'different reproduction';
  assert.equal(finish(input).status, blocked);
  assert.deepEqual(reviewed(input).findingSummary.unresolved, [cloud]);
  confirm(duplicate, input.roles[1], original);
  assert.equal(finish(input).status, ready);

  input.roles[0].findings[0].cause = 'unrelated';
  original.finding = { ...qa, cause: 'unrelated' };
  duplicate.duplicateOf = original.finding;
  confirm(duplicate, input.roles[1], original);
  assert.equal(finish(input).status, blocked);
});

test('再掲されない以前の所見は元の参照を保ち、新対象で修正を検証するまで停止する', () => {
  const before = fixture(sha256('previous'), oldHead);
  addFinding(before.reviews.cloud, 'previous-gap');
  const { unresolved } = reviewed(before).findingSummary;
  assert.equal(unresolved.length, 1);
  const [previous] = unresolved;
  assert.equal(previous.targetId, before.targetId);
  assert.equal(previous.head, oldHead);

  const input = fixture();
  input.reviews.previous = unresolved;
  assert.equal(finish(input).status, blocked);
  assert.deepEqual(reviewed(input).findingSummary.unresolved, [previous]);

  const fixed = decision(previous, 'fix', { status: 'fixed', verifiedTargetId: before.targetId });
  input.findingDispositions = [fixed];
  assert.equal(finish(input).status, blocked);
  fixed.verifiedTargetId = input.targetId;
  assert.equal(finish(input).status, blocked);
  fixed.verifiedHead = head;
  const result = reviewed(input);
  assert.equal(result.status, ready);
  assert.deepEqual(result.findingSummary.unresolved, []);
});

test('追加 task の原文を読み、処置を全体判定へ含める', () => {
  const input = fixture();
  const extra = addRole(input, 'harness-qa', 'qa-extra', 'compatibility');
  addTeamFinding(extra, 'optional-output', 'minor');
  const pending = reviewed(input);
  assert.equal(pending.status, blocked);
  assert.equal(pending.findingSummary.bySource['harness-qa'], 1);
  const [finding] = pending.findingSummary.unresolved;
  assert.equal(finding.attemptId, extra.attemptId);
  assert.equal(finding.rawRef, extra.rawRef);
  input.findingDispositions = [decision(finding, 'defer')];
  assert.equal(finish(input).status, ready);

  input.roles.pop();
  assert.equal(finish(input).status, blocked);
});

test('入力の欠落や矛盾を検知し、帰属できた所見は原文の番号のまま残す', () => {
  const valid = fixture();
  const { previous, ...noPrevious } = valid.reviews;
  const [qa, reviewer] = valid.roles;
  for (const fields of [
    { reviews: undefined }, { reviews: null }, { reviews: noPrevious },
    { roles: [qa, reviewer, { ...qa, attemptId:'unknown', count:1, findings:[{}] }] },
    { outstanding: ['承認待ち'] }
  ]) {
    assert.equal(reviewed({ ...valid, ...fields }).findingSummary.outcome, 'blocked', JSON.stringify(fields));
  }
  type DamagedChecks = { roles: Reply[]; reviews: {
    head: string; mapping: Clean['mapping']; ci: Clean['ci'];
    local: { rawRef: string; exit: number; workId: string };
    cloud: { head: string; rawRef: string; thorough: boolean; verified: boolean; complete: boolean };
  } };
  for (const change of [
    e => { e.reviews.head = e.reviews.mapping.head = e.reviews.ci.head = e.reviews.cloud.head = 'short'; },
    e => { e.reviews.local.rawRef = ' '; },
    e => { e.reviews.cloud.rawRef = e.roles[0].rawRef; },
    e => { e.reviews.cloud.thorough = false; },
    e => { e.reviews.local.exit = 1; },
    e => { e.reviews.local.workId = 'another'; },
    e => { e.reviews.cloud.verified = false; },
    e => { e.reviews.cloud.complete = false; },
  ] satisfies ((input: DamagedChecks) => void)[]) {
    const input = fixture();
    change(input);
    assert.equal(reviewed(input).findingSummary.outcome, 'blocked', String(change));
  }
  const input = fixture();
  const local = { ...input.reviews.local, count: 2, findings: [
    { severity: 'unknown', cause: 'bad' }, { severity: 'P2', cause: 'known' }
  ] };
  const { bySource, unresolved, total, outcome } = reviewed({ ...input, reviews: { ...input.reviews, local } }).findingSummary;
  assert.equal(bySource['local-review'], null);
  assert.equal(outcome, 'blocked');
  assert.equal(total, 1);
  assert.equal(unresolved[0].number, 2);
});

test('原文の帰属・重大度・処置と追補の一致を必須とし、本人の判断待ちを残す', () => {
  const input = fixture();
  addFinding(input.reviews.cloud, 'old-debt', 'P3');
  const [ref] = reviewed(input).findingSummary.unresolved;
  const accepted = decision(ref, 'accept', { remainingImpact:'diagnostic only' });
  input.findingDispositions.push(accepted);
  assert.equal(finish(input).status, blocked);
  confirm(accepted, input.roles[1]);
  assert.equal(reviewed(input).findingSummary.accepted, 1);
  for (const change of [
    (e, d) => { d.finding.head = oldHead; },
    (e, d) => { d.finding.rawRef = 'other'; },
    (e, d) => { d.finding.source = 'local-review'; },
    (e, d) => { d.finding.severity = 'minor'; },
    (e, d) => { assert.ok(d.confirmation); d.confirmation.evidence = e.roles[1].rawRef; },
    (e, d) => { assert.ok(d.confirmation); d.confirmation.attemptId = 'old'; },
    (e, d) => { d.evidence = 'after confirmation'; },
    (e, d) => { e.findingDispositions.push(e.findingDispositions[0]); },
    (e, d) => { d.status = 'fix-required'; },
    (e, d) => { d.status = 'pending'; },
  ] satisfies ((e: Evidence, d: { finding: Finding; confirmation?: Confirmation; evidence: string; status: string }) => void)[]) {
    const e = structuredClone(input);
    const [d] = e.findingDispositions;
    change(e, d);
    const { outcome, unresolved } = reviewed(e).findingSummary;
    assert.equal(outcome, 'blocked', String(change));
    assert.deepEqual(unresolved, [ref]);
  }
});

test('再検査で前回の QA が消えても元の参照で追跡し、同じ所見は二重計上しない', () => {
  const input = fixture();
  addTeamFinding(input.roles[0], 'regression', 'major');
  const [old] = reviewed(input).findingSummary.unresolved;
  input.reviews.previous = [old];
  assert.equal(reviewed(input).findingSummary.total, 1);
  const next = { ...input.roles[0], attemptId:'qa-next', rawRef:'qa-next-result', findings:[], count:0 };
  reserve(input.work, { id:next.attemptId, role:next.role, agent:next.agent, targetId:next.targetId,
    kind:'fix', progress:sha256('corrected input') }, 3);
  settle(input.work, next.attemptId, 'completed', 4);
  input.roles[0] = next;
  assert.deepEqual(reviewed(input).findingSummary.unresolved, [old]);
  input.findingDispositions.push(decision(old, 'refute'));
  assert.equal(finish(input).status, blocked);
  confirm(input.findingDispositions[0], input.roles[1]);
  const saved: unknown = JSON.parse(JSON.stringify(input));
  assert.ok(ledgerRecord(saved) && ledgerRecord(saved.work));
  const result = reviewed({ ...saved, work: saved.work });
  assert.equal(result.findingSummary.outcome, 'justified');
  assert.equal(result.findingSummary.items[0].carried, true);
  assert.deepEqual(result.findingSummary.bySource, zeroCounts);
  for (const previous of [[old,old], [{...old,workId:'other'}], [{...old,attemptId:'unknown'}], [null]]) {
    assert.equal(finish({...input, reviews:{...input.reviews, previous}}).status, blocked);
  }
});

test('修正済みの旧所見に新しい再発を重複として結んでも終了しない', () => {
  const before = fixture(sha256('old'), oldHead);
  addFinding(before.reviews.local, 'regression');
  const [old] = reviewed(before).findingSummary.unresolved;
  const input = fixture();
  input.reviews.previous = [old];
  addTeamFinding(input.roles[0], 'regression', 'minor');
  const current = reviewed(input).findingSummary.items.find(item => !item.carried)?.finding;
  assert.ok(current);
  input.findingDispositions = [
    decision(old, 'fix', { status:'fixed', verifiedTargetId:input.targetId }),
    decision(current, 'duplicate', { duplicateOf:old }),
  ];
  assert.equal(finish(input).status, blocked);
  assert.deepEqual(reviewed(input).findingSummary.unresolved, [current]);
});

test('同じ原文の件数を減らしたり、旧対象の判断だけで新版の未解決を閉じたりしない', () => {
  const before = fixture(sha256('old'), oldHead);
  addFinding(before.reviews.local, 'scope', 'minor');
  const [ref] = reviewed(before).findingSummary.unresolved;
  const d = decision(ref, 'defer');
  before.reviews.previous = [ref];
  before.findingDispositions = [d];
  before.reviews.local.count = 0;
  before.reviews.local.findings = [];
  assert.equal(finish(before).status, blocked);

  const input = fixture();
  input.reviews.previous = [ref];
  input.findingDispositions = [d];
  assert.equal(finish(input).status, blocked);
  d.verifiedTargetId = input.targetId;
  assert.equal(finish(input).status, ready);
});

test('経路が異なる同じ番号を分離し、重大度に応じて追補を検査する', () => {
  const input = fixture();
  addTeamFinding(input.roles[0], 'a', 'minor');
  addTeamFinding(input.roles[1], 'b', 'major');
  addFinding(input.reviews.local, 'c', 'P0');
  addFinding(input.reviews.cloud, 'd', 'P1');
  const refs = reviewed(input).findingSummary.unresolved;
  const decisions = refs.map(ref => decision(ref, 'refute'));
  input.findingDispositions = decisions;
  assert.equal(reviewed(input).findingSummary.unresolved.length, 3);
  for (const d of decisions) if (d.finding.severity !== 'minor') confirm(d, input.roles[1]);
  const result = reviewed(input);
  assert.equal(result.status, ready);
  assert.equal(result.findingSummary.total, 4);
  assert.equal(result.findingSummary.nonBlocking, 4);
  assert.deepEqual(result.findingSummary.bySource,
    { 'harness-qa':1, 'harness-reviewer':1, 'local-review':1, 'cloud-review':1 });
});

test('持ち越した原文を他の対象や追補へ流用しない', () => {
  const before = fixture(sha256('old'), oldHead);
  addFinding(before.reviews.cloud, 'past');
  const [old] = reviewed(before).findingSummary.unresolved;
  const input = fixture();
  input.reviews.previous = [old];
  addFinding(input.reviews.local, 'now');
  const [now] = reviewed(input).findingSummary.unresolved;
  const d = decision(now, 'refute');
  confirm(d, input.roles[0]);
  input.findingDispositions = [d, decision(old, 'fix', { status:'fixed', verifiedTargetId:input.targetId, verifiedHead:head })];
  assert.equal(finish(input).status, ready);
  assert.ok(typeof old.rawRef === 'string');
  d.confirmation.evidence = old.rawRef;
  assert.deepEqual(reviewed(input).findingSummary.unresolved, [now]);
  confirm(d, input.roles[0]);
  input.reviews.cloud.rawRef = old.rawRef;
  assert.equal(reviewed(input).findingSummary.bySource['cloud-review'], null);
  assert.deepEqual(reviewed(input).findingSummary.unresolved, [now, old]);
});

test('原文の衝突時は先に読んだ担当の確認も無効にし、元の重大度を保持する', () => {
  const input = fixture();
  addFinding(input.reviews.local, 'now', 'P1');
  const [ref] = reviewed(input).findingSummary.unresolved;
  const d = decision(ref, 'refute');
  confirm(d, input.roles[0]);
  input.findingDispositions = [d];
  assert.equal(finish(input).status, ready);
  const collision = structuredClone(input);
  collision.roles[1].rawRef = collision.roles[0].rawRef;
  assert.deepEqual(reviewed(collision).findingSummary.unresolved, [ref]);
  input.reviews.previous = [ref];
  input.reviews.local.findings[0].severity = 'P3';
  const result = reviewed(input);
  assert.equal(result.status, blocked);
  assert.deepEqual(result.findingSummary.unresolved, [{ ...ref, severity:'P3' }, ref]);
  const next = fixture(sha256('next'), oldHead);
  next.reviews.previous = result.findingSummary.carryForward;
  assert.equal(finish(next).status, blocked);
  assert.deepEqual(reviewed(next).findingSummary.unresolved, next.reviews.previous);
});

test('参照が衝突した後続経路の重大所見を引き継ぐ', () => {
  for (const source of ['cloud', 'independent']) {
    const input = fixture();
    const cloud = source === 'cloud';
    const reply = cloud ? input.reviews.cloud : input.roles[1];
    reply.rawRef = cloud ? input.reviews.local.rawRef : input.roles[0].rawRef;
    if ('role' in reply) addTeamFinding(reply, 'later', 'major');
    else addFinding(reply, 'later', 'P1');
    const { outcome, unresolved, carryForward } = reviewed(input).findingSummary;
    assert.equal(outcome, 'blocked');
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].cause, 'later');
    assert.deepEqual(carryForward, unresolved);
  }
});

test('独立確認待ちの重複は再掲のない元所見も引き継いで再検証する', () => {
  const before = fixture(sha256('old'), oldHead);
  addFinding(before.reviews.local, 'common', 'P3');
  addFinding(before.reviews.cloud, 'common');
  const [original, duplicate] = reviewed(before).findingSummary.unresolved;
  const a = decision(original, 'refute');
  const b = decision(duplicate, 'duplicate', { duplicateOf: original });
  before.findingDispositions = [a, b];
  const { unresolved, carryForward } = reviewed(before).findingSummary;
  assert.deepEqual(unresolved, [duplicate]);
  assert.deepEqual(carryForward, [original, duplicate]);
  const next = fixture();
  next.reviews.previous = carryForward;
  a.verifiedTargetId = b.verifiedTargetId = next.targetId;
  b.verifiedHead = head;
  next.findingDispositions = [a, b];
  assert.equal(finish(next).status, blocked);
  confirm(b, next.roles[1], a);
  assert.equal(finish(next).status, ready);
  assert.deepEqual(reviewed(next).findingSummary.carryForward, []);
});

test('同じ試行への複数の応答も判読できた所見を失わない', () => {
  const input = fixture();
  const second = structuredClone(input.roles[0]);
  second.rawRef = 'another-reply';
  addTeamFinding(second, 'later', 'major');
  input.roles.push(second);
  const summary = reviewed(input).findingSummary;
  assert.equal(summary.outcome, 'blocked');
  assert.equal(summary.bySource['harness-qa'], null);
  assert.equal(summary.unresolved[0].rawRef, second.rawRef);
});

test('担当の場所・成立条件を訂正したら訂正前の処置と確認で終了しない', () => {
  for (const role of [0, 1]) for (const field of ['location', 'condition'] as const) {
    const input = fixture();
    addTeamFinding(input.roles[role], 'same', 'major');
    const [original] = reviewed(input).findingSummary.unresolved;
    const d = decision(original, 'refute');
    confirm(d, input.roles[1 - role]);
    input.findingDispositions = [d];
    assert.equal(finish(input).status, ready);
    input.roles[role].findings[0][field] = 'corrected';
    const result = reviewed(input);
    assert.equal(result.status, blocked);
    const [updated] = result.findingSummary.unresolved;
    d.finding = updated;
    assert.equal(finish(input).status, blocked);
    confirm(d, input.roles[1 - role]);
    assert.equal(finish(input).status, ready);
    input.reviews.previous = [original];
    assert.deepEqual(reviewed(input).findingSummary.unresolved, [updated, original]);
  }
});

test('対象照合や処置一覧の不整合では処置済みの重複元も含めて全件を保持する', () => {
  const input = fixture();
  addFinding(input.reviews.local, 'shared', 'P3');
  addFinding(input.reviews.cloud, 'shared', 'P3');
  const refs = reviewed(input).findingSummary.unresolved;
  const [original, duplicate] = refs;
  input.findingDispositions = [decision(original, 'refute'), decision(duplicate, 'duplicate', { duplicateOf: original })];
  assert.equal(finish(input).status, ready);
  for (const change of [
    e => { e.reviews.mapping.targetId = sha256('wrong'); },
    e => { e.findingDispositions.push(e.findingDispositions[1]); },
    e => { e.reviews.ci.passed = false; },
    e => { e.outstanding = ['pending']; }
  ] satisfies ((input: { reviews: { mapping: Clean['mapping']; ci: { passed: boolean } };
    findingDispositions: Decision[]; outstanding?: string[] }) => void)[]) {
    const copy = structuredClone(input);
    change(copy);
    const summary = reviewed(copy).findingSummary;
    assert.equal(summary.outcome, 'blocked');
    assert.deepEqual(summary.carryForward, refs);
    assert.deepEqual(summary.unresolved, refs);
  }
});

test('旧 HEAD は原文の HEAD で保持し、同じ HEAD の再検証だけを一度数える', () => {
  const input = fixture();
  addFinding(input.reviews.cloud, 'prior');
  input.reviews.cloud.head = oldHead;
  const pending = reviewed(input).findingSummary;
  assert.equal(pending.bySource['cloud-review'], null);
  assert.equal(pending.carryForward[0].head, oldHead);
  const next = fixture(sha256('next'), oldHead);
  next.reviews.previous = pending.carryForward;
  next.reviews.cloud.rawRef = input.reviews.cloud.rawRef;
  addFinding(next.reviews.cloud, 'prior');
  const { items } = reviewed(next).findingSummary;
  assert.equal(items.length, 1);
  assert.equal(items[0].finding.targetId, next.targetId);
  const d = decision(items[0].finding, 'refute');
  confirm(d, next.roles[1]);
  next.findingDispositions = [d];
  assert.equal(finish(next).status, ready);
  next.reviews.cloud.findings[0].severity = 'P3';
  assert.equal(finish(next).status, blocked);
});

test('原因の転記不足で原文を失わず、訂正まで次版も保留する', () => {
  const before = fixture(sha256('old'), oldHead);
  const local = { ...before.reviews.local, count: 1, findings: [{ severity: 'P2', cause: undefined }] };
  const input = fixture();
  input.reviews.previous = reviewed({ ...before, reviews: { ...before.reviews, local } }).findingSummary.carryForward;
  assert.equal(input.reviews.previous[0].severity, 'P2');
  assert.equal(finish(input).status, blocked);
  assert.deepEqual(reviewed(input).findingSummary.carryForward, input.reviews.previous);
});

test('別対象の再発を次版に持ち越しても修正済みの元所見だけで閉じない', () => {
  const input = fixture();
  const refs = ['a', 'b'].map(id => {
    const before = fixture(sha256(id));
    addFinding(before.reviews.local, 'again', 'P3');
    return reviewed(before).findingSummary.unresolved[0];
  });
  input.reviews.previous = refs;
  const fixed = { status:'fixed' as const, verifiedTargetId:input.targetId };
  input.findingDispositions = [decision(refs[0], 'fix', fixed),
    decision(refs[1], 'duplicate', { duplicateOf:refs[0], verifiedTargetId:input.targetId })];
  assert.equal(finish(input).status, blocked);
  input.findingDispositions[1] = decision(refs[1], 'fix', fixed);
  assert.equal(finish(input).status, ready);
});

test('旧対象の担当応答も台帳と一致した場合だけ所見を保持する', () => {
  const input = fixture();
  const old = sha256('previous');
  input.work.attempts[0].targetId = input.roles[0].targetId = old;
  addTeamFinding(input.roles[0], 'past', 'major');
  const summary = reviewed(input).findingSummary;
  assert.equal(summary.outcome, 'blocked');
  assert.equal(summary.carryForward[0].targetId, old);
  input.roles[0].agent = 'wrong';
  assert.equal(reviewed(input).findingSummary.carryForward.length, 0);
});

test('同じ対象 ID でも別 HEAD の Cloud 再発には個別の修正確認を求める', () => {
  const input = fixture();
  const refs = ['b', 'c'].map(id => {
    const before = fixture(sha256('old'), id.repeat(40));
    addFinding(before.reviews.cloud, 'same', 'P3');
    return reviewed(before).findingSummary.unresolved[0];
  });
  input.reviews.previous = refs;
  const fixed = { status:'fixed' as const, verifiedTargetId:input.targetId, verifiedHead:head };
  input.findingDispositions = [decision(refs[0], 'fix', fixed),
    decision(refs[1], 'duplicate', { duplicateOf:refs[0], verifiedTargetId:input.targetId, verifiedHead:head })];
  assert.equal(finish(input).status, blocked);
  assert.deepEqual(reviewed(input).findingSummary.carryForward, refs);
  input.findingDispositions[1] = decision(refs[1], 'fix', fixed);
  assert.equal(finish(input).status, ready);
});

test('同じ原文を再照合しても旧参照は承認に使わず重複元の引継ぎに使う', () => {
  const before = fixture(sha256('old'));
  addFinding(before.reviews.cloud, 'same', 'P3');
  const [old] = reviewed(before).findingSummary.unresolved;
  const input = fixture();
  input.reviews.previous = [old];
  addFinding(input.reviews.cloud, 'same', 'P3');
  addFinding(input.reviews.local, 'same', 'P3');
  const [local, current] = reviewed(input).findingSummary.unresolved;
  const d = decision(local, 'duplicate', { duplicateOf:old });
  input.findingDispositions = [decision(current, 'refute'), d];
  assert.equal(finish(input).status, blocked);
  assert.deepEqual(reviewed(input).findingSummary.carryForward, [local, current]);
  d.duplicateOf = current;
  assert.equal(finish(input).status, ready);
});

test('対象 ID が同じでも旧 Cloud 所見には最新 HEAD の再検証が必要', () => {
  const before = fixture(sha256('current'), oldHead);
  addFinding(before.reviews.cloud, 'old', 'P3');
  const [ref] = reviewed(before).findingSummary.unresolved;
  const input = fixture();
  input.reviews.previous = [ref];
  const d = decision(ref, 'defer', { verifiedTargetId:input.targetId, verifiedHead:oldHead });
  input.findingDispositions = [d];
  assert.equal(finish(input).status, blocked);
  d.verifiedHead = head;
  assert.equal(finish(input).status, ready);
  input.reviews.head = oldHead;
  const { targetId, ...noTarget } = input;
  const { cloud, ...reviews } = input.reviews;
  const missing = reviewed({ ...noTarget, reviews }).findingSummary;
  assert.equal(missing.outcome, 'blocked');
  assert.deepEqual(missing.carryForward, [ref]);
});

test('同じ HEAD での Cloud 再検査は直接でも重複経由でも修正確認にならない', () => {
  const before = fixture(sha256('old'));
  addFinding(before.reviews.local, 'same', 'P3');
  addFinding(before.reviews.cloud, 'same', 'P3');
  const [local, cloud] = reviewed(before).findingSummary.unresolved;
  for (const latest of [head, oldHead]) {
    const input = fixture(sha256('current'), latest);
    input.reviews.cloud.rawRef = 'new-report';
    input.reviews.previous = [local, cloud];
    const checked = { verifiedTargetId:input.targetId, verifiedHead:latest };
    const fixed = { ...checked, status:'fixed' as const };
    for (const d of [decision(cloud, 'fix', fixed), decision(cloud, 'duplicate', { ...checked, duplicateOf:local })]) {
      input.findingDispositions = [decision(local, 'fix', fixed), d];
      const result = reviewed(input);
      assert.equal(result.status, latest === head ? blocked : ready);
      assert.deepEqual(result.findingSummary.unresolved, latest === head ? [cloud] : []);
    }
  }
});

test('任意の再検証情報も全経路で最新の対象と HEAD に一致させる', () => {
  for (const carried of [true, false]) {
    const input = fixture();
    if (carried) {
      const old = fixture(sha256('previous'));
      addFinding(old.reviews.cloud, 'old', 'P3');
      input.reviews.previous = reviewed(old).findingSummary.unresolved;
      input.reviews.cloud.rawRef = 'fresh';
    } else {
      for (const role of input.roles) addTeamFinding(role, 'role', 'minor');
      for (const reply of [input.reviews.local, input.reviews.cloud]) addFinding(reply, 'external', 'P3');
    }
    const refs = reviewed(input).findingSummary.unresolved;
    input.findingDispositions = refs.map(ref => decision(ref, 'refute', carried ? { verifiedTargetId:input.targetId } : {}));
    assert.equal(finish(input).status, ready);
    for (const d of input.findingDispositions) {
      for (const [key, wrong, correct] of [['verifiedHead', oldHead, head], ['verifiedTargetId', sha256('wrong'), input.targetId]] as const) {
        d[key] = wrong;
        assert.equal(finish(input).status, blocked);
        d[key] = correct;
        assert.equal(finish(input).status, ready);
      }
    }
  }
});

test('受容済みの残存影響を未処置と区別して次版へ引き継ぐ', () => {
  const before = fixture(sha256('old'), oldHead);
  addFinding(before.reviews.local, 'limited', 'P3');
  addFinding(before.reviews.local, 'blocking');
  const [limited, blocking] = reviewed(before).findingSummary.unresolved;
  const d = decision(limited, 'accept', { remainingImpact:'limited impact' });
  confirm(d, before.roles[1]);
  before.findingDispositions = [d];
  const first = reviewed(before).findingSummary;
  assert.deepEqual(first.unresolved, [blocking]);
  assert.deepEqual(first.carryForward, [limited, blocking]);
  const input = fixture();
  input.reviews.previous = first.carryForward;
  const fixed = { status:'fixed' as const, verifiedTargetId:input.targetId };
  d.verifiedTargetId = input.targetId;
  input.findingDispositions = [d, decision(blocking, 'fix', fixed)];
  assert.equal(finish(input).status, blocked);
  confirm(d, input.roles[1]);
  const result = reviewed(input).findingSummary;
  assert.equal(result.outcome, 'justified');
  assert.equal(result.accepted, 1);
  assert.equal(result.items[0].remainingImpact, d.remainingImpact);
  assert.deepEqual(result.carryForward, [limited]);
  input.findingDispositions[0] = decision(limited, 'fix', fixed);
  assert.deepEqual(reviewed(input).findingSummary.carryForward, []);
});

test('残る元所見と重複を全経路から保持し、元判断の変更には重複側の再確認を求める', () => {
  const input = fixture();
  addTeamFinding(input.roles[0], 'same', 'minor');
  addFinding(input.reviews.cloud, 'same');
  addFinding(input.reviews.local, 'same', 'P3');
  const refs = reviewed(input).findingSummary.unresolved;
  const qa = refs.find(ref => ref.source === 'harness-qa');
  assert.ok(qa);
  const original = decision(qa, 'accept', { remainingImpact:'small' });
  const [local, cloud] = refs.slice(0, 2).map(ref => decision(ref, 'duplicate', { duplicateOf:qa }));
  input.findingDispositions = [original, local, cloud];
  confirm(original, input.roles[1]);
  confirm(cloud, input.roles[1], original);
  const first = reviewed(input).findingSummary;
  assert.equal(first.outcome, 'justified');
  assert.deepEqual(first.unresolved, []);
  assert.deepEqual(first.carryForward, refs);
  input.reviews.previous = first.carryForward;
  const revised = decision(qa, 'refute');
  input.findingDispositions[0] = revised;
  assert.equal(finish(input).status, blocked);
  assert.deepEqual(reviewed(input).findingSummary.carryForward, refs);
  confirm(cloud, input.roles[1], revised);
  assert.equal(finish(input).status, ready);
  assert.deepEqual(reviewed(input).findingSummary.carryForward, []);
});
