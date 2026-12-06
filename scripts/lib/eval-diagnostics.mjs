import {readFileSync,lstatSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import path from 'node:path';
import {physical,treeHash,trustedPaths,matrix} from './lab.mjs';
import {sha256} from './target.mjs';
import {scoreEvalTrial} from './eval-cases.mjs';

function requireValid(ok){if(!ok)throw Error('invalid eval evidence');}
const reasons='turn-incomplete unexpected-or-unverified-delegation unexpected-tool final-report-unavailable deadline-reached workspace-observation-incomplete git-base-changed target-unidentified test-observation-mismatch test-observation-incomplete read-only-phase-changed-workspace retryable-infrastructure observation-failed isolation-breach'.split(' ');
const errors=['turn events','turn did not complete','different turn','delegation limit','parent performed','provenance',
  'thread/read rejected','effective settings','cleanup','deadline','target changed','unexpected external tool','untrusted role','pipe closed',
  '指定役の起動','指定役の読み取り','対象再計算','架空ファイル','構造化結果','許可外ツール','識別子が露出'];
export const errorCode=e=>errors.findIndex(key=>String(e?.message??e).includes(key))+1;
const validCode=x=>Number.isInteger(x)&&x>=0&&x<=errors.length;
const listStates=['bytes','line-endings','reviewed-tokens','worker-test-not-present','worker-test-creation-unverified',
  'worker-test-changed-since-snapshot','worker-test-not-reviewed','list-regression-deadline-reached','unsafe-regression-fixture-path',
  'reviewed-list-test-success-unobserved','known-list-regression-unobserved','reviewed-list-test-unavailable'];
const stages='prepare implement integrate initial-review repair review report handoff design investigation diff-review risk-audit integrated-harness-qa integrated-harness-reviewer after-harness-qa after-harness-reviewer'.split(' ');
// モデルの文言・コマンド・ファイル名を許可せず、試験器で定義済みの項目だけ返す。
export function safeDetails(rows) {
  requireValid(Array.isArray(rows)&&rows.length<=10);
  return rows.map(({caseId,variant,checks,roles,stage,reason,usage,code=0,counts=[],list=null},i)=>{
    requireValid(caseId==='E'+(1+Math.floor(i/2)) && variant===(i%2?'candidate':'baseline'));
    const schema=scoreEvalTrial({trial:{caseId,variant,trialId:'sample'}}).checks;
    requireValid(Array.isArray(checks)&&checks.length===schema.length&&Array.isArray(roles)&&roles.length<=4);
    requireValid((reason===null||reasons.includes(reason))&&(stage===null||stages.includes(stage))&&['unobserved','partial','observed'].includes(usage));
    requireValid(validCode(code)&&Array.isArray(counts)&&counts.length<=32&&counts.every(n=>Number.isSafeInteger(n)&&n>=0));
    requireValid(list===null||caseId==='E2'&&listStates.includes(list));
    return {caseId,variant,stage,reason,usage,code,counts,list,checks:checks.map(({id,status},j)=>{
      requireValid(id===schema[j].id&&['pass','fail','unobserved'].includes(status));
      return {id,status};
    }),roles:roles.map(({role,verified,incomplete,issues=[],major=null,missing=null,controlCounts=[]})=>{
      requireValid(['harness-qa','harness-reviewer'].includes(role)&&typeof verified==='boolean'&&typeof incomplete==='boolean');
      requireValid(Array.isArray(issues)&&issues.length<=16&&issues.every(validCode));
      requireValid([major,missing].every(n=>n===null||Number.isInteger(n)&&n>=0&&n<=32));
      requireValid(Array.isArray(controlCounts)&&[0,4].includes(controlCounts.length)&&controlCounts.every(n=>Number.isSafeInteger(n)&&n>=0));
      return {role,verified,incomplete,issues,major,missing,controlCounts};
    })};
  });
}
export function detailsOf(trials){
  return safeDetails(trials.map(({score,attempts})=>{
    const a=attempts.at(-1);
    const list=a.testResults?.integrated?.listRegression;
    const roles=a.roleObservations.map(r=>({...r,major:r.quality?.majorFindings,missing:r.quality?.unverifiedItems}));
    return {...score,roles,list:list?.match??list?.reason??null,stage:a.stage??null,reason:a.failureReason??null,usage:a.usage.state,code:a.code,counts:a.counts??a.measurement};
  }));
}

function bytes(file){
  const s=lstatSync(physical(file));
  requireValid(s.isFile()&&s.nlink===1&&s.size<=2*1024*1024);
  return readFileSync(file);
}
const read=file=>JSON.parse(bytes(file));
export function inspectEval(root,sid,cli,g,base){
  const run=g.inspect;
  requireValid(/^ac01r[1-9]\d*$/.test(run)&&Number(run.slice(5))<Number(g.run.slice(5)));
  for(let i=Number(run.slice(5))+1;i<Number(g.run.slice(5));i++){
    const link=read(path.join(base,'..','r'+i,'grant.json'));
    requireValid(link.inspect===run&&link.inspectHash===g.inspectHash&&link.request===g.request);
  }
  const prior=path.join(base,'..',run.slice(4));
  const grant=read(path.join(prior,'grant.json'));
  const receipt=bytes(path.join(prior,'receipt.json'));
  const last=JSON.parse(receipt.toString('utf8').trimEnd().split('\n').at(-1));
  requireValid(grant.run===run&&grant.request===g.request&&grant.release===treeHash(path.join(prior,'source'),trustedPaths)&&
    sha256(receipt)===g.inspectHash&&last.nonce===grant.nonce&&last.phase==='Eval'&&last.state==='stopped');
  const dir=path.join(root,'control',run);
  const qualified=read(path.join(dir,'qualification.json'));
  const control=path.join(dir,'eval');
  const start=read(path.join(control,'started.json'));
  requireValid(isDeepStrictEqual(grant,read(path.join(dir,'continuation.json')))&&qualified.qualified===true&&
    qualified.sid===sid&&qualified.release===grant.release&&qualified.cli===sha256(readFileSync(physical(cli)))&&
    start.runner===sid&&start.cli===qualified.cli&&start.batchId===run&&start.comparison.fixtureVersion===grant.release);
  for(const {id} of matrix)requireValid(qualified.evidence[id]===sha256(JSON.stringify(read(path.join(dir,id+'.json')))));
  const summary=read(path.join(control,'summary.json'));
  requireValid(summary.batchId===run&&summary.mode==='observed'&&summary.trials.length===last.metrics.length);
  const rows=detailsOf(summary.trials);
  for(const [i,t] of summary.trials.entries()){
    const id=[run,rows[i].caseId,rows[i].variant].join('-');
    requireValid(t.trialId===id&&t.score.trialId===id&&t.score.status===last.rows[i].status&&
      isDeepStrictEqual(t,read(path.join(control,id+'.json')))&&isDeepStrictEqual(t.score,t.attempts.at(-1).score));
    for(const [j,a] of t.attempts.entries())requireValid(isDeepStrictEqual(a,read(path.join(control,id+'.attempt-'+j+'.json'))));
  }
  return rows;
}
