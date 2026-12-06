import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConsultationBallot } from '../scripts/lib/eval-consultations.mjs';
import { assessBallot } from '../scripts/lib/assess-ballot.mjs';
import { createEvalBatch, scoreEvalTrial, summarizeEvalBatch } from '../scripts/lib/eval-cases.mjs';
import { saveNew } from '../scripts/lib/lab.mjs';

test('E4の追補は採点済みの項目だけを更新し、元試行とSkillの欠測を保持',async t=>{
  const root=mkdtempSync(path.join(tmpdir(),'harness-ballot-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'control/ac/eval'),ballots=path.join(dir,'ballots');mkdirSync(ballots,{recursive:true});
  const ballot=await createConsultationBallot({workspaces:[],reports:[]});
  const card=ballot.cards[0];
  card.answer={state:'awaiting-human',claims:[{claim:'架空テスト用の記録',sources:[{path:'src/view.mjs',line:1}]}]};
  const review={source:'human',ballotId:ballot.ballotId,cards:[{requestId:card.requestId,criteria:Object.keys(card.criteria).map(criterion=>({
    criterion,status:'supported',reason:'一次資料の該当箇所を確認した。',claimIndex:0}))}]};
  const trial={trialId:'ac-E4-candidate',caseId:'E4',variant:'candidate'},original=scoreEvalTrial({trial});
  saveNew(path.join(dir,trial.trialId+'.json'),{score:original});
  saveNew(path.join(dir,trial.trialId+'-ballot.json'),{trialId:trial.trialId,ballotId:ballot.ballotId});
  saveNew(path.join(ballots,ballot.ballotId+'.json'),ballot);
  saveNew(path.join(ballots,ballot.ballotId+'.review.json'),review);
  const result=assessBallot({root},'ac',trial.trialId);
  assert.equal(result.status,'unobserved');
  assert.equal(result.checks.filter(c=>c.status==='pass').length,1);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir,trial.trialId+'.json'))).score,original);
  assert.equal(result.ok,false);
  assert.deepEqual(assessBallot({root},'ac',trial.trialId),result);
});

test('両版の匿名票で全10試行と比較件数を再集計し、初回集計・試行・途中の追補を保持する', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-assessment-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'control', 'ac', 'eval');
  const ballots = path.join(dir, 'ballots');
  mkdirSync(ballots, { recursive: true });
  const batch = createEvalBatch({ batchId: 'ac', comparison: {
    cliVersion: 'fixture', model: 'fixture', reasoningEffort: 'fixture', fixtureVersion: 'fixture', tools: [],
  } });
  saveNew(path.join(dir, 'started.json'), { batchId: 'ac', comparison: batch.comparison });
  const reviews = {};
  const trials = [];
  const protectedFiles = new Map();
  for (const { trialId, caseId, variant } of batch.trials) {
    const trial = { trialId, caseId, variant };
    let score = { ...trial, status: 'pass', checks: scoreEvalTrial({ trial }).checks.map(({id,group}) =>
      ({ id, group, status: 'pass' })) };
    if (caseId === 'E4') {
      const snapshot = { source: 'observed', digest: 'd'.repeat(64), files: [] };
      const skills = { design: 'design-review', 'risk-audit': 'repo-risk-audit', investigation: 'bug-investigation',
        'diff-review': 'strict-diff-review' };
      score = scoreEvalTrial({ trial, baselineSnapshot: snapshot }, {
        snapshots: { after: snapshot }, events: { workspaceWrites: { source: 'observed', count: 0 },
          skillProxy: { source: 'observed', records: Object.entries(skills).map(([requestId,skill]) => ({ trialId,requestId,skill })) } },
      });
      // 初版は代理による合否を持たず、直接観測を比較項目に入れていた。
      score.checks = score.checks.filter(c => !c.id.startsWith('skill-evidence-'))
        .map(c => c.group === 'direct' ? { ...c, group: 'comparison' } : c);
      const ballot = await createConsultationBallot({ workspaces: [], reports: [] });
      for (const card of ballot.cards) card.answer = { state: 'awaiting-human', claims: [{ sources: [{ path: 'src/view.mjs', line: 1 }] }] };
      saveNew(path.join(dir, trialId + '-ballot.json'), { trialId, ballotId: ballot.ballotId });
      saveNew(path.join(ballots, ballot.ballotId + '.json'), ballot);
      reviews[variant] = { source: 'human', ballotId: ballot.ballotId, cards: ballot.cards.map(card => ({
        requestId: card.requestId, criteria: Object.keys(card.criteria).map(criterion => ({
          criterion, claimIndex: 0, status: 'supported', reason: '架空の出典を照合した。' })),
      })) };
    }
    const saved = { trialId, score, attempts: [{ score, status: 'finished' }] };
    trials.push(saved);
    const file = path.join(dir, trialId + '.json');
    saveNew(file, saved);
    protectedFiles.set(file, readFileSync(file));
  }
  const original = { ...summarizeEvalBatch(batch, trials.map(t => t.score)), mode: 'observed', state: 'finished', trials, ok: false };
  const initial = path.join(dir, 'summary.json');
  saveNew(initial, original);
  protectedFiles.set(initial, readFileSync(initial));
  const submit = v => saveNew(path.join(ballots, reviews[v].ballotId + '.review.json'), reviews[v]);
  const pendingReview = path.join(ballots, reviews.baseline.ballotId + '.review.json');
  saveNew(pendingReview, { ...reviews.baseline, cards: [] });
  submit('candidate');
  const first = assessBallot({ root }, 'ac', 'ac-E4-candidate');
  assert.equal(first.ok, false);
  assert.equal(first.status, 'pass');
  const partial = path.join(dir, first.summaryFile);
  protectedFiles.set(partial, readFileSync(partial));
  // 1依頼の不合格は確定しても、ほかの3依頼を未採点のまま比較完了にできない。
  const failed = structuredClone(reviews.baseline);
  failed.cards[0].criteria[0].status = 'unsupported';
  writeFileSync(pendingReview, JSON.stringify({ ...failed, cards: failed.cards.slice(0,1) }), 'utf8');
  const mixed = assessBallot({ root }, 'ac', 'ac-E4-baseline');
  assert.equal(mixed.status, 'fail');
  assert.equal(mixed.checks.filter(c=>c.group==='comparison' && c.status==='unobserved').length, 3);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.technicalStatus, '未完了・判断待ち');
  writeFileSync(pendingReview, JSON.stringify(failed), 'utf8');
  const observedFailure = assessBallot({ root }, 'ac', 'ac-E4-baseline');
  assert.equal(observedFailure.status, 'fail');
  assert.equal(observedFailure.ok, true);
  writeFileSync(pendingReview, JSON.stringify(reviews.baseline), 'utf8');
  const complete = assessBallot({ root }, 'ac', 'ac-E4-baseline');
  const final = JSON.parse(readFileSync(path.join(dir, complete.summaryFile)));
  assert.equal(complete.ok, true);
  assert.equal(final.ok, true);
  assert.equal(final.results.filter(r => r.status === 'pass').length, 10);
  assert.equal(final.comparison.baseline.comparisonChecks.unobserved, 0);
  assert.equal(final.comparison.candidate.comparisonChecks.unobserved, 0);
  for (const trial of final.trials.filter(t => t.score.caseId === 'E4')) {
    assert.equal(trial.score.checks.filter(c => c.group === 'direct' && c.status === 'unobserved').length, 4);
    assert.equal(trial.score.checks.filter(c => c.basis === 'proxy').length, 4);
    assert.equal(trial.attempts[0].score.status, 'unobserved');
  }
  assert.equal(assessBallot({ root }, 'ac', 'ac-E4-candidate').summaryFile, complete.summaryFile);
  for (const [file, bytes] of protectedFiles) assert.deepEqual(readFileSync(file), bytes);
  const candidateBallot = path.join(ballots, reviews.candidate.ballotId + '.json');
  const otherBallot = path.join(ballots, reviews.baseline.ballotId + '.json');
  writeFileSync(candidateBallot, readFileSync(otherBallot));
  assert.throws(() => assessBallot({ root }, 'ac', 'ac-E4-candidate'), /does not match/);
});

test('最長の仕事IDに属するE4試行だけを許可する',async()=>{
  const {validBallotId}=await import('../scripts/lib/assess-ballot.mjs');
  const run='x'.repeat(64);
  for(const v of ['baseline','candidate'])assert.equal(validBallotId(run,run+'-E4-'+v),true);
  for(const bad of ['x-E4-candidate',run+'-E1-candidate',run+'-E4-candidate/..'])assert.equal(validBallotId(run,bad),false);
  assert.equal(validBallotId(run+'a',run+'a-E4-baseline'),false);
});
