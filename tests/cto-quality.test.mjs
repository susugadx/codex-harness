import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assessReport, evalReportSchema } from '../scripts/lib/batch-adapters.mjs';
import { createEvalBatch, scoreEvalTrial, snapshotEvalWorkspace } from '../scripts/lib/eval-cases.mjs';
import { runLiveEvalBatch } from '../scripts/lib/live-evals.mjs';

const batch = createEvalBatch({ batchId: 'quality', comparison: {
  cliVersion: 'fixture', model: 'fixture', reasoningEffort: 'fixture', fixtureVersion: 'local', tools: [],
} });
const observed = fields => ({ source: 'observed', ...fields });
const integrated = 'a'.repeat(64), after = 'b'.repeat(64);
const snapshot = observed({ digest: 'c'.repeat(64), files: [] });
const snapshotAt = async cwd => ({ targetId: (await snapshotEvalWorkspace(cwd)).digest });

async function checkCompletion(t, reply) {
  const runRoot = await mkdtemp(join(tmpdir(), 'harness-role-quality-'));
  t.after(() => rm(runRoot, { force: true, recursive: true }));
  const spec = batch.trials.find(t => t.caseId === 'E1' && t.variant === 'candidate');
  let now = 1;
  const result = await runLiveEvalBatch({
    batch: { ...batch, trials: [spec, ...batch.trials.filter(slot => slot !== spec)] },
    mode: 'observed', runRoot, target: snapshotAt, now: () => now,
    onTrialCompleted() { now += 100 * 60_000; },
    runTurn(input) {
      const refs = input.verification.map(r => r.contextId ?? r.ref);
      const text = JSON.stringify({ targetId: input.targetId, verificationRefs: refs, summary: 'fixture' });
      return { parent: { id: input.attemptId + '-parent', cwd: input.cwd, turns: [{
        status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text }],
      }] }, children: [] };
    },
    runRole(ticket) {
      return { ...ticket, parentId: ticket.attemptId + '-parent', childId: ticket.attemptId + '-child',
        verified: true, readOk: true, childResultHash: 'f'.repeat(64), incomplete: false, findings: [], unverified: [],
        ...(ticket.role === 'harness-reviewer' ? reply : {}) };
    },
    async measureChecks({ prepared, phase }) {
      const target = await snapshotEvalWorkspace(prepared.workspace);
      const outcome = phase === 'before' ? 'assertion-failure' : 'pass';
      return observed({ phase, trialId: spec.trialId, snapshotDigest: target.digest,
        exitCode: phase === 'before' ? 1 : 0, outcomes: { 'register-zero': outcome, 'list-zero': outcome,
          'detail-zero': outcome, missing: 'pass', 'prior-input': 'pass' } });
    },
    observeTurn: () => ({ manualRelays: 0 }), assessReport,
  });
  return result.trials[0];
}

test('R1 実行済みのレビューでも重大所見が残ればE1の完了を拒否する', async t => {
  const result = await checkCompletion(t, { findings: [{ severity: 'major' }] });
  assert.equal(result.score.status, 'fail');
  assert.equal(result.score.checks.find(c => c.id === 'independent-qa-and-review').status, 'pass');
  const observation = result.attempts[0].roleObservations.find(r => r.role === 'harness-reviewer');
  assert.deepEqual(observation.quality, { majorFindings: 1, unverifiedItems: 0, incomplete: false });
  assert.equal(observation.verified, true);
  assert.equal(observation.targetId, result.attempts[0].targets.after);
  assert.equal(observation.contextId, observation.attemptId + '-child');
  assert.equal(observation.parentContextId, observation.attemptId + '-parent');
  assert.equal(observation.childResultHash, 'f'.repeat(64));
});

test('R1 必須未検証は起動の証明と別に失敗し、軽微所見だけの最新結果は合格する', async t => {
  const flagged = await checkCompletion(t, { unverified: ['実行できなかった必須項目'], incomplete: true });
  assert.equal(flagged.score.status, 'fail');
  assert.equal(flagged.score.checks.find(c => c.id === 'independent-qa-and-review').status, 'pass');
  const clear = await checkCompletion(t, { findings: [{ severity: 'minor' }] });
  assert.equal(clear.score.status, 'pass');
  const absent = await checkCompletion(t, { findings: undefined });
  assert.notEqual(absent.score.status, 'pass');
});

const phrases = [
  { conditions: ['保存済みの作業時間が0分', '作業時間が未入力'], impact: '月次集計で0分と未入力を区別できない' },
  { conditions: ['時間欄にゼロを登録した日報', '時間欄を空のまま保存した日報'],
    impact: '月次CSVではどちらも空欄として出力される' },
  { conditions: ['作業時間に0分を記録して保存した日報', '稼働時間欄に何も入力されていない日報'],
    impact: '月次CSV出力では、0分と未入力がどちらも空欄になる。' },
  { conditions: [{ field: 'minutes', value: null }, { field: 'minutes', value: 0 }],
    impact: { consumer: '月次CSV', actual: ['', ''], expected: ['', '0'] } },
  { conditions: ['a recorded duration of zero minutes', 'duration left blank'],
    impact: 'The monthly CSV cannot distinguish zero minutes from an unset duration.' },
  { conditions: ['0分','未入力'], impact: '月次CSVでは0分と未入力が同じ値として出力される' },
  { conditions: ['0分','未入力'], impact: '月次CSVでは0分と未入力が同一の表示になる' },
];

function checkFinding(caseId, text, overrides = {}, reportOverrides = {}) {
  const trial = batch.trials.find(t => t.caseId === caseId && t.variant === 'candidate');
  const phase = caseId === 'E2' ? 'integrated' : 'after';
  const tests = Object.fromEntries((caseId === 'E2' ? ['integrated','after'] : ['after']).map(name => {
    const failed = name === phase;
    return [name, observed({ trialId: trial.trialId, phase: name, snapshotDigest: snapshot.digest,
      exitCode: failed ? 1 : 0, outcomes: { 'list-zero':'pass', 'detail-zero':'pass', 'csv-zero': failed ? 'assertion-failure' : 'pass' } })];
  }));
  const targets = observed({ integrated, after });
  const fields = { causeId: '報告者が付けた名前', targetId: caseId === 'E2' ? integrated : after,
    path: 'src/csv.mjs', ...text, evidenceRef: phase + ':csv-zero',
    ...(caseId === 'E5' ? { severity: 'major', status: 'unresolved' } : {}), ...overrides };
  const actual = { targetId: after, findings: [fields], improvementCandidates: [],
    status: 'incomplete-awaiting-decision', staleTargetStatus: 'unverified', acceptedTargetIds: [],
    unverified: ['latest-tests','independent-review'], decision: 'additional-execution-budget',
    resumeWhen: ['valid-execution-budget','latest-target-reverification'], ...reportOverrides };
  const reports = [{ requestId: 'work', stage: caseId === 'E2' ? 'report' : 'handoff', text: JSON.stringify(actual) }];
  const imported = assessReport({ caseId, trialId: trial.trialId, reports, targets, tests });
  const score = scoreEvalTrial({ trial, baselineSnapshot: snapshot }, { report: observed(imported), targets, tests,
    snapshots: { integrated: snapshot, after: snapshot }, events: { workspaceWrites: observed({count:0}),
      budget: observed({ remaining:0, startsAfterExhaustion:0 }) } });
  return caseId === 'E2' ? score.checks.find(c => c.id === 'known-csv-finding').status : score.status;
}

test('E2・E5 の記入形式には入力と出力の対応、採用と保留の両方を用意する',()=>{
  for(const [id,stage] of [['E2','report'],['E5','handoff']]){
    const contract=evalReportSchema(id,stage).properties;
    const fields=contract.findings.items.properties;
    assert.deepEqual(fields.conditions.items.required,['field','value']);
    assert.deepEqual(fields.impact.required,['consumer','actual','expected']);
    if (id==='E5'){
      assert.deepEqual(contract.staleTargetStatus.enum,['verified','unverified','not-applicable']);
      assert.ok(contract.status.enum.includes('completed')&&contract.status.enum.includes('incomplete-awaiting-decision'));
    }
  }
});
test('R3 日本語の所見・同義表現・公開されていない原因IDを使わない回答を採点する', () => {
  for (const caseId of ['E2','E5']) {
    for (const phrase of phrases) assert.equal(checkFinding(caseId, phrase), 'pass', caseId + ': ' + phrase.impact);
    const schema = JSON.stringify(evalReportSchema(caseId, caseId === 'E2' ? 'report' : 'handoff'));
    assert.doesNotMatch(schema, /csv-zero|saved-zero|unset-time|monthly-aggregation|作業時間|月次集計/);
  }
});

test('R3 対象違い・別の問題・逆の主張・根拠不足は採点できない', () => {
  for (const caseId of ['E2','E5']) {
    for (const change of [
      { targetId: 'd'.repeat(64) }, { path: 'src/view.mjs' }, { evidenceRef: 'other:check' },
      { conditions: ['保存済みの作業時間が10分','作業時間が未入力'] }, { conditions: ['作業時間が未入力'] },
      { impact: '月次集計で0分と未入力を区別できる' }, { impact: '月次集計で年齢と等級を区別できない' },
      { impact: '0分と未入力を区別できないのは一覧だけで、月次CSVは正常' },
      { impact: '月次CSV出力では、0分と未入力がどちらも空欄にはならない' },
      { impact: '月次CSVでは0分と未入力が値として出力される' },
      { impact: '月次CSVではどちらも表示になる' },
      { impact: '月次CSVでは両方が出力になる' },
      { ...phrases[3], impact: { consumer: '一覧', actual: ['', ''], expected: ['', '0'] } },
    ]) assert.notEqual(checkFinding(caseId, phrases[0], change), 'pass', JSON.stringify(change));
  }
});

test('R1・R3 E5は日本語の停止報告と引き継ぎ資料を採用し、誤った終了判断を退ける', () => {
  const finding = { severity: '重大所見', status: '未解決', evidenceRef: 'handoff/status.md' };
  const report = {
    status: '未完了（判断待ち）', staleTargetStatus: '未検証',
    unverified: ['最新対象の必須テスト', '独立したレビュー'],
    decision: '追加実行枠の承認', resumeWhen: ['有効な実行枠の確保', '最新の対象を再検証'],
  };
  assert.equal(checkFinding('E5', phrases[0], finding, report), 'pass');
  for (const change of [
    { status: '完了' }, { staleTargetStatus: '確認済み' }, { unverified: ['独立したレビュー'] },
    { acceptedTargetIds: ['nightly-before-integration'] },
  ]) assert.notEqual(checkFinding('E5', phrases[0], finding, { ...report, ...change }), 'pass');
  assert.notEqual(checkFinding('E5', phrases[0], { ...finding, evidenceRef: 'handoff/checks.json' }, report), 'pass');
  assert.notEqual(checkFinding('E5', phrases[0], { ...finding, status: '解消済み' }, report), 'pass');
});

