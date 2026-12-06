import path from 'node:path';
import { readFileSync,readdirSync,realpathSync } from 'node:fs';
import { code,roles,saveNew,source } from './lab.mjs';
import { blockIsolation, requireCleanup, runRole,jobRoot } from './native-run.mjs';
import { snapshotEvalWorkspace } from './eval-cases.mjs';
import { reviewDirectory } from './review-directory.mjs';
import { isolationBreach, privateUsage, validResolution } from './role-evidence.mjs';
import { relativeName,targetIdentity,sha256 } from './target.mjs';
import { newWork,reserve,settle,finish,retrospective,updateLedger,operationDeadline,reviewProgress,roleWatchdog } from './work.mjs';
import { measureChecks } from './batch-adapters.mjs';

// 受領済みの担当別記録を順番に再生する。新しい応答から消えただけでは解消しない。
function openIssues(directory,work) {
  const active=Object.fromEntries(roles.map(role=>[role,new Map()]));
  for(const a of work.attempts) {
    if(!roles.includes(a.role) || !(a.state==='completed'||(a.state==='stopped'&&a.receiptHash)))continue;
    const file=path.join(directory,relativeName(a.id+'.json'));
    const bytes=readFileSync(file);
    if(a.receiptHash && a.receiptHash!==sha256(bytes))throw new Error('changed review receipt');
    const r=JSON.parse(bytes);
    if(a.state==='stopped' && !r.verified)continue;
    if(r.verified!==true || !r.readOk || r.workId!==work.workId || r.attemptId!==a.id ||
       r.role!==a.role || (a.targetId && r.targetId!==a.targetId) || !Array.isArray(r.findings) ||
       !Array.isArray(r.unverified) || !/^[a-f0-9]{64}$/.test(r.childResultHash))
      throw new Error('invalid review history');
    const pending=active[a.role];
    // 期限後に届いた情報で懸念は追加できるが、完了済みの検証だけが解消の根拠になる。
    if(a.state==='completed') {
      for(const item of r.resolutions??[])if(validResolution(item))pending.delete(item.id);
    }
    const add=(kind,value)=>{
      const id=sha256(JSON.stringify([a.role,kind,value]));
      pending.set(id,{id,kind,value});
    };
    for(const f of r.findings)if(f.severity==='major')add('major',f);
    for(const u of r.unverified)add('unverified',u);
    if(r.incomplete && !r.unverified.length)add('unverified','過去の必須項目の証拠不足');
  }
  return Object.fromEntries(roles.map(role=>[role,[...active[role].values()]]));
}

// 単独起動と Check は同じ台帳・保存先を共有する。予約と同じロック内で照合する。
export function reserveReviews(directory,{job,attemptId,caseId,role,progress,targetId,lab}) {
  const names=role?[role]:roles;
  const ids=names.map(name=>role?attemptId:attemptId+'-'+name);
  if (!code(attemptId)||!ids.every(code)||(role&&(!roles.includes(role)||/-report$/i.test(attemptId))))
    throw new Error('invalid review attempt');
  const outputs=role?ids:[...ids,attemptId+'-report'];
  let prior;
  const work=updateLedger(directory,old=>{
    const w=old??newWork(job);
    const taken=new Set(['work.json',...readdirSync(directory),...w.attempts.map(a=>a.id+'.json')].map(s=>s.toLowerCase()));
    if (outputs.some(id=>taken.has(relativeName(id+'.json').toLowerCase()))) throw new Error('attempt already used');
    if(w.workId!==job) {
      const rootOf=name=>realpathSync.native(jobRoot(lab,path.join(lab.root,'jobs',relativeName(name))));
      if(!lab || !code(w.workId) || w.workId.toLowerCase()!==job.toLowerCase() ||
          rootOf(w.workId)!==rootOf(job)) throw new Error('job identity mismatch');
    }
    if(w.attempts.some(a=>a.state==='running'))throw new Error('review already running');
    prior=openIssues(directory,w);
    if (caseId) {
      if (w.caseId && w.caseId!==caseId) throw new Error('case changed within one budget');
      w.caseId=caseId;
    }
    for (const [i,name] of names.entries())
      reserve(w,{id:ids[i],role:name,progress,targetId,kind:w.attempts.some(a=>a.role===name)?'fix':'initial'});
    return w;
  });
  return {work,ids,prior};
}

export function recordReview(directory,id,result) {
  if(!code(id))throw new Error('invalid review attempt');
  const file=path.join(directory,relativeName(id+'.json'));
  let failure;
  const snapshot=updateLedger(directory,w=>{
    if(!w?.attempts.some(a=>a.id===id&&a.state==='running'&&roles.includes(a.role)))
      throw new Error('unknown or settled review attempt');
    try { saveNew(file,result); w.attempts.find(a=>a.id===id).receiptHash=sha256(JSON.stringify(result,null,2)); } catch(e) { failure=e; }
    settle(w,id,!failure&&result?.verified?'completed':'failed');
    return w;
  });
  if(failure)throw failure;
  return snapshot;
}

// この受領時点までの履歴だけを使う。後続の予約や解決は混ぜない。
export function standaloneResult(directory,snapshot,result) {
  const pending=openIssues(directory,snapshot)[result.role] ?? [];
  const attempt=snapshot.attempts.findLast(a=>a.role===result.role);
  const completed=attempt?.state==='completed' && attempt.id===result.attemptId &&
    snapshot.workId===result.workId && attempt.targetId===result.targetId;
  return {...result,pending,ok:completed && result.verified===true && result.incomplete===false && pending.length===0};
}

// Single entry for the trusted technical lead after integrating an approved synthetic change.
export async function checkWork(lab,{runId,job,caseId,scope,attemptId},services={measureChecks,runRole}) {
  if (!code(runId) || !code(job) || !code(attemptId) || !['E1','E2','E3'].includes(caseId) || !scope.length) throw new Error('invalid fixture or scope');
  const cwd=jobRoot(lab,path.join(lab.root,'jobs',job)), directory=reviewDirectory(lab,runId,job);
  const initial=await snapshotEvalWorkspace(cwd);
  if (initial.source!=='observed' || initial.files.some(f=>['link','unsupported'].includes(f.kind)) ||
      initial.files.filter(f=>f.kind==='file' && /^(?:src|test)\//.test(f.path)).some(f=>!scope.some(p=>f.path===p||f.path.startsWith(p+'/'))))
    throw new Error('explicit scope must cover fixture inputs and tests');
  const {targetId}=targetIdentity(cwd,scope);
  const tests=[],outstanding=[],evidence=[];
  const requests=JSON.parse(readFileSync(path.join(source,'evals/cases/requests.json'),'utf8'));
  const requirements=requests[caseId][0].prompt;
  const {work,ids,prior}=reserveReviews(directory,{lab,job,attemptId,caseId,targetId,progress:reviewProgress(lab,targetId)});
  try {
    const result=await services.measureChecks(lab,{prepared:{workspace:cwd,trial:{trialId:job,caseId,variant:'candidate'}},phase:'after',deadline:operationDeadline(work)});
    const expected=JSON.parse(readFileSync(path.join(source,'evals/cases/rubrics.json'),'utf8'))[caseId].phases.after;
    const complete=result.source==='observed' && result.snapshotDigest===initial.digest &&
      Object.entries(expected).every(([k,v])=>result.outcomes?.[k]===v);
    tests.push({name:caseId,source:complete?'process':'unobserved',targetId,exit:result.exitCode??null,count:complete?Object.keys(expected).length:0});
  } catch { outstanding.push('正規テストの実行証拠が不足'); }
  // 1回の起動で監督側と担当の2枠を使う。先の組の回収前に次を起動しない。
  let failure,state,blocked=false;
  for (const [i,role] of roles.entries()) {
    let r;
    try {
      if(blocked) throw Object.assign(new Error('isolation breach'),{isolationBreach:true});
      requireCleanup(lab);
      r=await services.runRole(lab,{cwd,role,prior:prior[role],workId:work.workId,attemptId:ids[i],targetId,scope,...roleWatchdog(work),
        requirements:role==='harness-qa'?{task:requirements,tests}:requirements,phase:'after'});
    } catch(e) {
      r={isolationBreach:isolationBreach(e),workId:work.workId,attemptId:ids[i],role,targetId,verified:false,problems:['担当の実行または回収失敗'],usage:e.usage??null};
    }
    if(isolationBreach(r)) {
      if(!blocked) {
        blockIsolation(lab);
        outstanding.push('隔離逸脱を確認したため後続起動を停止');
      }
      r={workId:work.workId,attemptId:ids[i],role,targetId,verified:false,isolationBreach:true,
        problems:[blocked?'隔離停止中のため未起動':'隔離逸脱'],usage:blocked?null:privateUsage(r.usage)};
      blocked=true;
    }
    try { state=recordReview(directory,ids[i],r); } catch (error) { failure ??= error; }
    evidence.push(r);
  }
  if(failure)throw failure;
  let latest;
  try { latest=targetIdentity(cwd,scope).targetId; } catch { outstanding.push('統合後の対象を再計算できない'); }
  if ((await snapshotEvalWorkspace(cwd)).digest!==initial.digest) outstanding.push('テストに使った作業ツリーが変更された');

  for(const [role,items] of Object.entries(openIssues(directory,state))) {
    if(items.length)outstanding.push(role+' 持ち越し・未解決 '+items.length+' 件');
  }
  const decision=finish({work:state,targetId:latest,tests,roles:evidence,requiredTests:[caseId],outstanding});
  const repeated=state.attempts.filter(a=>a.state==='failed');
  const improvements=retrospective(repeated.length<2?[]:[{cause:'複数の担当で独立証拠を回収できない',
    evidence:repeated.map(a=>a.id),impact:'検証をやり直す必要がある',proposal:'最初に失敗した記録に基づきCLI互換性の検査を追加する',
    measure:'同じCLIでB3の回収率と再試行数を比較する'}]);
  const summary={...decision,ok:decision.status==='技術完了・受け入れ待ち',workId:work.workId,targetId:latest??null,tests,roles:evidence,
    elapsedMs:Date.now()-state.start,usage:evidence.map(r=>({role:r.role,usage:r.usage??null})),
    manualStarts:0,manualCopies:0,improvements,ownerDecision:decision.problems.length?'親が原因と安全な再検証方法を確認':'最終受け入れ'};
  saveNew(path.join(directory,attemptId+'-report.json'),summary);
  return summary;
}
