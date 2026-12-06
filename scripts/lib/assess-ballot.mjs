import path from 'node:path';
import { existsSync, linkSync, readFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assessConsultation } from './eval-consultations.mjs';
import { createEvalBatch, scoreConsultationChecks, scoreEvalTrial, summarizeEvalBatch, technicalEvalResult } from './eval-cases.mjs';
import { json, saveNew, physical, code } from './lab.mjs';
import { sha256 } from './target.mjs';

const digest = value => sha256(JSON.stringify(value));
const variants = ['baseline', 'candidate'];

// 追補を同じ内容で再生成できる。読取り側には完成したファイルだけを公開する。
function publish(dir, stem, value) {
  const name = stem + '-' + digest(value) + '.json';
  const dest = path.join(dir, name);
  const temp = path.join(dir, randomUUID() + '.tmp');
  saveNew(temp, value);
  try {
    try { linkSync(temp, dest); }
    catch (error) {
      if (error.code !== 'EEXIST' || !isDeepStrictEqual(json(physical(dest)), value)) throw error;
    }
  } finally { unlinkSync(temp); }
  return name;
}

function readBallot(control, trialId, required) {
  const linkFile = path.join(control, trialId + '-ballot.json');
  if (!required && !existsSync(linkFile)) return;
  const link = json(physical(linkFile));
  if (link.trialId !== trialId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(link.ballotId)) {
    throw new Error('invalid ballot ID');
  }
  const ballots = path.join(control, 'ballots');
  const ballot = json(physical(path.join(ballots, link.ballotId + '.json')));
  if (ballot.ballotId !== link.ballotId || (link.ballotDigest !== undefined && link.ballotDigest !== digest(ballot))) {
    throw new Error('ballot does not match original trial');
  }
  const reviewFile = path.join(ballots, link.ballotId + '.review.json');
  if (!required && !existsSync(reviewFile)) return { ballotId: link.ballotId };
  const review = json(physical(reviewFile));
  const report = assessConsultation({ ballot, review });
  if (!report) {
    if (required) throw new Error('no independently assessed deliverables');
    return { ballotId: link.ballotId };
  }
  return { ballotId: link.ballotId, ballotDigest: digest(ballot), reviewDigest: digest(review), report };
}

function assessTrial(original, input) {
  const score = original.score;
  const revised = scoreEvalTrial({ trial: score }, { report: { ...input.report, source: 'observed' } });
  const checks = score.checks.filter(check => !check.id.startsWith('deliverable-')).concat(
    revised.checks.filter(check => check.id.startsWith('deliverable-')));
  const assessed = scoreConsultationChecks(score, checks);
  // 読み取り専用段階の逸脱、起動失敗、未観測の実行は人の成果物採点で解除しない。
  const attempt = original.attempts?.at(-1);
  if (attempt?.status === 'incomplete' || score.status === 'fail') {
    if (score.status === 'fail') assessed.status = 'fail';
    else if (assessed.status === 'pass') assessed.status = 'unobserved';
  }
  return { ...assessed, ballotId: input.ballotId, judgedBy: 'human',
    ballotDigest: input.ballotDigest, reviewDigest: input.reviewDigest, originalScoreDigest: digest(score) };
}

export function validBallotId(runId, trialId) {
  return code(runId) && variants.some(v => trialId === runId + '-E4-' + v);
}
export function assessBallot(lab, runId, trialId) {
  if (!validBallotId(runId, trialId)) throw new Error('unknown consultation trial');
  const control = physical(path.join(lab.root, 'control', runId, 'eval'));
  const summaryPath = path.join(control, 'summary.json');
  const original = existsSync(summaryPath) ? json(physical(summaryPath)) : undefined;
  let batch;
  if (original) {
    const start = json(physical(path.join(control, 'started.json')));
    if (original.batchId !== runId || original.mode !== 'observed' || start.batchId !== runId) throw new Error('batch mismatch');
    batch = createEvalBatch({ batchId: runId, comparison: start.comparison });
  }
  const amendments = new Map(), ballots = new Set();
  for (const variant of variants) {
    const id = runId + '-E4-' + variant;
    const input = readBallot(control, id, id === trialId);
    if (!input) continue;
    if (ballots.has(input.ballotId)) throw new Error('shared consultation ballot');
    ballots.add(input.ballotId);
    if (!input.report) continue;
    const saved = json(physical(path.join(control, id + '.json')));
    if (saved.score?.trialId !== id || saved.score?.caseId !== 'E4' || saved.score?.variant !== variant ||
        (saved.trialId !== undefined && saved.trialId !== id)) throw new Error('trial mismatch');
    if (original && !isDeepStrictEqual(original.trials.find(t => t.trialId === id), saved)) {
      throw new Error('trial differs from original batch');
    }
    amendments.set(id, assessTrial(saved, input));
  }
  const current = amendments.get(trialId);
  const references = [...amendments].map(([id, value]) => ({ trialId: id, ballotId: value.ballotId,
    file: publish(control, id + '-assessment', value) }));
  if (!original) return { ...current, ok: false, technicalStatus: '未完了・判断待ち', summaryFile: null, assessments: references };
  const trials = original.trials.map(t => amendments.has(t.trialId) ? { ...t, score: amendments.get(t.trialId) } : t);
  const summary = technicalEvalResult({ ...original, ...summarizeEvalBatch(batch, trials.map(t => t.score)), trials,
    originalSummary: 'summary.json', originalSummaryDigest: sha256(readFileSync(summaryPath)), assessments: references });
  const summaryFile = publish(control, 'summary-assessed', summary);
  return { ...current, ok: summary.ok, technicalStatus: summary.technicalStatus, summaryFile, assessments: references };
}
