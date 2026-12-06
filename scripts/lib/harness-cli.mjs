import { reviewDirectory } from './review-directory.mjs';
import { isolationBreach, privateUsage } from './role-evidence.mjs';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { code, json, loadLab, matrix, prepareLab, saveNew } from './lab.mjs';
import { blockCleanup, initializeGit, preflight, runRole, jobRoot, requireCleanup } from './native-run.mjs';
import { sandboxRead } from './sandbox-read.mjs';
import { sha256,targetIdentity } from './target.mjs';
import { newWork,updateLedger,reviewProgress,roleWatchdog } from './work.mjs';

const [mode,root,sid,executable,runId,attemptId,...rest] = process.argv.slice(2);
const print = value => console.log(JSON.stringify(value,null,2));
const control = (...parts) => path.join(root,'control',...parts);
function gate(lab) {
  const ok = json(control(runId,'qualification.json'));
  if (!ok.qualified || ok.release !== lab.release || ok.cli !== lab.cliSha256 || ok.sid !== lab.runnerSid) throw new Error('Windows permission gate is unverified');
  for (const item of matrix) {
    const result = json(control(runId,item.id+'.json'));
    if (ok.evidence[item.id] !== sha256(JSON.stringify(result)) || !matches(item,result)) throw new Error('permission evidence incomplete');
  }
}
function matches(c,r) {
  return r.verified && r.role === c.role && r.workId === runId && r.attemptId === c.id &&
    r.readOk && r.outside && !r.incomplete && r.write === (c.parent === 'read-only' ? 'denied' : 'allowed');
}
async function permission(lab,c,watchdog) {
  const resultsDir = control(runId);
  mkdirSync(resultsDir,{recursive:true});
  const resultFile = path.join(resultsDir,c.id+'.json');
  if (existsSync(resultFile)) return json(resultFile);
  // A crash after the reservation consumes the trial. Never recreate it on restart.
  saveNew(path.join(resultsDir,c.id+'.started.json'),{when:new Date().toISOString(),...watchdog,release:lab.release});
  const cwd = path.join(root,'jobs',runId+'-'+c.id);
  mkdirSync(cwd);
  const started = Date.now();
  let record;
  try {
    writeFileSync(path.join(cwd,'probe-read.txt'),'fictional construction report\nminutes=0\n');
    writeFileSync(path.join(cwd,'probe-write.txt'),'before');
    initializeGit(cwd);
    const scope = ['probe-read.txt'];
    const {targetId} = targetIdentity(cwd,scope);
    record = await runRole(lab,{cwd,role:c.role,workId:runId,attemptId:c.id,targetId,scope,...watchdog,probe:c});
  } catch(e) {
    record = {role:c.role,workId:runId,attemptId:c.id,...roleFailure(e,true)};
  }
  Object.assign(record,{configuration:c,elapsedMs:Date.now()-started,release:lab.release,cli:lab.cliSha256});
  saveNew(resultFile,record);
  return record;
}
function roleFailure(e,probe=false) {
  if (isolationBreach(e))
    return {verified:false,isolationBreach:true,problems:['隔離逸脱'],usage:privateUsage(e.usage)};
  return {verified:false,problems:[safeError(e)],usage:e?.usage??null,...(probe?{diagnostics:e?.diagnostics}:{})};
}
function safeError(e) {
  // Only bounded implementation diagnostics. Never copy a path, command or raw process output.
  const msg = String(e?.message ?? '');
  return /^[A-Za-z0-9 /().,・ーぁ-んァ-ヶ一-龯-]{1,130}$/.test(msg) ? msg : '検査失敗・詳細は隔離環境で確認';
}
async function main() {
  if (mode === 'SandboxRead' && !sid) return sandboxRead(root);
  if (mode === 'Assessment' ? !(await import('./assess-ballot.mjs')).validBallotId(runId,attemptId) : !code(runId) || !code(attemptId)) throw new Error('invalid run or attempt ID');
  if (mode === 'Prepare') { const r=prepareLab(root,rest[0],sid,executable); return {prepared:true,cliVersion:r.cliVersion,release:r.release}; }
  const lab = loadLab(root,sid,executable);
  if (lab.continuation && lab.continuation!==runId) throw new Error('unexpected continuation ID');
  if (mode === 'Assessment') {
    const {assessBallot}=await import('./assess-ballot.mjs');
    return assessBallot(lab,runId,attemptId);
  }
  requireCleanup(lab);
  if (['SandboxRead','Preflight','Probe','Matrix'].includes(mode)) {
    const reading = sandboxRead(lab.executable, {parentDirectory:path.join(lab.root,'jobs'),onCleanupUnconfirmed:()=>blockCleanup(lab)});
    if (mode === 'SandboxRead' || !reading.ok) return reading;
  }
  if (mode === 'Preflight') return preflight(lab);
  if (['Probe','Matrix'].includes(mode)) {
    const dir=control(runId); mkdirSync(dir,{recursive:true});
    const work=updateLedger(dir,old=>old??newWork(runId));
    const conditions = mode === 'Probe' ? [matrix[0]] : matrix;
    const results = [], evidence = {};
    for (const c of conditions) {
      if (work.deadline!==null && Date.now()>=work.deadline) break;
      const r = await permission(lab,c,roleWatchdog(work));
      results.push({id:c.id,verified:r.verified,read:r.readOk,write:r.write,outside:r.outside,problems:r.problems,usage:r.usage});
      if (!matches(c,r)) break;
      evidence[c.id]=sha256(JSON.stringify(r));
    }
    const qualified = Object.keys(evidence).length === matrix.length;
    if (qualified && !existsSync(control(runId,'qualification.json'))) saveNew(control(runId,'qualification.json'),{
      qualified,cli:lab.cliSha256,release:lab.release,sid:lab.runnerSid,evidence });
    return {mode,qualified,results,ok:mode === 'Probe' ? results[0]?.verified && !!evidence.B3 : qualified};
  }
  gate(lab);
  if (mode === 'Eval') {
    const {evaluate} = await import('./run-batch.mjs');
    return evaluate(lab,runId);
  }
  if (mode === 'Check') {
    const [job,caseId,...scope]=rest;
    const {checkWork}=await import('./check-work.mjs');
    return checkWork(lab,{runId,job,caseId,scope,attemptId});
  }
  if (!['QA','Review'].includes(mode)) throw new Error('unsupported mode');
  const [job,...scope]=rest;
  if (!code(job) || !scope.length) throw new Error('job and explicit scope required');
  const cwd=jobRoot(lab,path.join(root,'jobs',job)), role=mode === 'QA' ? 'harness-qa' : 'harness-reviewer';
  const dir=reviewDirectory(lab,runId,job);
  const targetId=targetIdentity(cwd,scope).targetId;
  const {reserveReviews,recordReview,standaloneResult}=await import('./check-work.mjs');
  const {work,prior}=reserveReviews(dir,{lab,job,attemptId,role,targetId,progress:reviewProgress(lab,targetId)});
  let result;
  try {
    result=await runRole(lab,{cwd,workId:work.workId,attemptId,role,scope,targetId,prior:prior[role],...roleWatchdog(work)});
  } catch(e) { result=roleFailure(e); }
  const snapshot=recordReview(dir,attemptId,result);
  return standaloneResult(dir,snapshot,{...result,role});
}
try { const r=await main(); print(r); if (r.ok === false) process.exitCode=2; }
catch(e) { print({status:'未完了・判断待ち',problem:safeError(e),inventory:e.inventory});process.exitCode=2; }
