import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { prepareEvalTrial,snapshotEvalWorkspace } from '../scripts/lib/eval-cases.mjs';
import { checkWork,reserveReviews,recordReview } from '../scripts/lib/check-work.mjs';
import { jobRoot,initializeGit,verifyWriteRoots } from '../scripts/lib/native-run.mjs';
import { source } from '../scripts/lib/lab.mjs';
import { sha256 } from '../scripts/lib/target.mjs';

async function fixture(t) {
  const root=mkdtempSync(path.join(tmpdir(),'harness-check-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const name of ['jobs','control'])mkdirSync(path.join(root,name));
  const lab={root},cwd=path.join(root,'jobs','daily');
  await prepareEvalTrial({caseId:'E1',variant:'candidate',trialId:'daily'},{workspace:cwd});
  initializeGit(cwd);
  const args={runId:'test',job:'daily',caseId:'E1',scope:['src'],attemptId:'a'};
  if (existsSync(path.join(cwd,'test'))) args.scope.push('test');
  const outcomes=JSON.parse(readFileSync(path.join(source,'evals/cases/rubrics.json'),'utf8')).E1.phases.after;
  const services={
    async measureChecks(){return {source:'observed',snapshotDigest:(await snapshotEvalWorkspace(cwd)).digest,exitCode:0,outcomes};},
    async runRole(_,r){return {workId:r.workId,attemptId:r.attemptId,role:r.role,targetId:r.targetId,verified:true,readOk:true,
      incomplete:false,findings:[],unverified:[],parentId:'p-'+r.role,childId:'c-'+r.role,childResultHash:sha256(r.role),usage:[]};}
  };
  return {lab,cwd,args,services};
}
test('共通入口が2担当を起動・回収し1報にまとめる（注入した架空の観測）',async t=>{
  const {lab,args,services}=await fixture(t);
  let active=0,peak=0;
  const run=services.runRole;
  services.runRole=async(...params)=>{
    peak=Math.max(peak,++active);
    try {await new Promise(resolve=>setTimeout(resolve,10));return await run(...params);}
    finally {active--;}
  };
  const r=await checkWork(lab,args,services);
  assert.equal(peak,1);
  assert.equal(r.ok,true);assert.equal(r.roles.length,2);assert.equal(r.manualCopies,0);assert.deepEqual(r.improvements,[]);
  assert.ok(existsSync(path.join(lab.root,'control/.reviews/daily/a-report.json')));
  await assert.rejects(checkWork(lab,args,services),/attempt already/);
});
test('対象の変更が続く限りレビューを継続し、根拠のない再実行は起動前に拒否する',async t=>{
  const {lab,cwd,args,services}=await fixture(t);
  let launched=0;
  const run=services.runRole;
  services.runRole=async(lab,r)=>{
    assert.equal(r.deadline,null);
    assert.equal(r.idleMs,30*60000);
    launched++;
    const result=await run(lab,r);
    return {...result,verified:launched>2};
  };
  assert.equal((await checkWork(lab,args,services)).ok,false);
  await assert.rejects(checkWork(lab,{...args,attemptId:'rename'},services),/progress/);
  assert.equal(launched,2);
  for (let i=1;i<=3;i++) {
    writeFileSync(path.join(cwd,'src/csv.mjs'),'// updated fixture '+i);
    assert.equal((await checkWork(lab,{...args,attemptId:'fix'+i},services)).ok,true);
  }
  assert.equal(launched,8);
  const ledger=JSON.parse(readFileSync(path.join(lab.root,'control/.reviews/daily/work.json'),'utf8'));
  assert.equal(ledger.attempts.length,8);
  assert.equal(ledger.attempts[0].state,'failed');
  assert.equal(new Set(ledger.attempts.map(a=>a.progress)).size,4);
});
test('必須入力の範囲漏れと検査後のCSV変更で完了を拒否',async t=>{
  const {lab,cwd,args,services}=await fixture(t);
  await assert.rejects(checkWork(lab,{...args,scope:['src/view.mjs']},services),/scope must cover/);
  const original=services.runRole;services.runRole=async(lab,q)=>{
    if(q.role==='harness-qa')writeFileSync(path.join(cwd,'src/csv.mjs'),'// synthetic change');
    return original(lab,q);
  };
  assert.equal((await checkWork(lab,args,services)).status,'未完了・判断待ち');
});
test('単独の役割起動も台帳名・予約名・Windowsデバイス名・既存試行を拒否',async t=>{
  const {lab}=await fixture(t);
  const dir=path.join(lab.root,'control/.reviews/daily');
  const start=attemptId=>reserveReviews(dir,{job:'daily',role:'harness-qa',attemptId,progress:sha256(attemptId)});
  for(const id of ['work','WORK','a-RePoRt','con','LPT1'])assert.throws(()=>start(id),/attempt already|invalid/);
  assert.equal(existsSync(path.join(dir,'work.json')),false);
  start('single');
  assert.throws(()=>recordReview(dir,'../outside',{verified:true}),/invalid/);
  assert.throws(()=>recordReview(dir,'other',{verified:true}),/unknown/);
  assert.equal(existsSync(path.join(dir,'other.json')),false);
  assert.throws(()=>start('SINGLE'),/attempt already/);
  recordReview(dir,'single',{verified:true});
  assert.equal(JSON.parse(readFileSync(path.join(dir,'work.json'),'utf8')).attempts[0].state,'completed');
});
test('派生試行名と出力先を予約前に確認し、衝突で進捗を消費しない',async t=>{
  const {lab,args,services}=await fixture(t);
  const dir=path.join(lab.root,'control/.reviews/daily');
  mkdirSync(dir,{recursive:true});
  writeFileSync(path.join(dir,'A-REPORT.json'),'existing');
  await assert.rejects(checkWork(lab,args,services),/attempt already/);
  await assert.rejects(checkWork(lab,{...args,attemptId:'x'.repeat(48)},services),/invalid/);
  assert.equal(existsSync(path.join(dir,'work.json')),false);
  assert.equal(readFileSync(path.join(dir,'A-REPORT.json'),'utf8'),'existing');
  assert.equal((await checkWork(lab,{...args,attemptId:'x'.repeat(47)},services)).ok,true);
});
test('保存中の衝突時も両役を回収し、上書きせず失敗を台帳に残す',async t=>{
  const {lab,args,services}=await fixture(t);
  const dir=path.join(lab.root,'control/.reviews/daily');
  const run=services.runRole;
  services.runRole=async(lab,r)=>{
    if(r.role==='harness-qa')writeFileSync(path.join(dir,r.attemptId+'.json'),'existing');
    else await new Promise(resolve=>setTimeout(resolve,20));
    return run(lab,r);
  };
  await assert.rejects(checkWork(lab,args,services),{code:'EEXIST'});
  assert.equal(readFileSync(path.join(dir,'a-harness-qa.json'),'utf8'),'existing');
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir,'work.json'),'utf8')).attempts.map(a=>a.state),['failed','completed']);
  assert.equal(existsSync(path.join(dir,'a-report.json')),false);
});
test('Gitに触る前にリンクを拒否、余分な書き込み先・未回収のCLIを封鎖',async t=>{
  const {lab,cwd}=await fixture(t);
  const linked=path.join(lab.root,'jobs','linked');
  symlinkSync(lab.root,linked,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>jobRoot(lab,linked),/linked/);
  const policy={type:'workspaceWrite',excludeTmpdirEnvVar:true,excludeSlashTmp:true,writableRoots:[cwd]};
  assert.ok(verifyWriteRoots(policy,cwd));assert.equal(verifyWriteRoots({...policy,writableRoots:[lab.root]},cwd),false);
  assert.equal(verifyWriteRoots({...policy,excludeTmpdirEnvVar:false},cwd),false);
  writeFileSync(path.join(lab.root,'control/cleanup-blocked.json'),'{}');
  assert.throws(()=>jobRoot(lab,cwd),/cleanup/);
});

test('認定runの変更で進行中の予約や同じ条件の反復を回避できない',async t=>{
  const {lab,args,services,cwd}=await fixture(t);
  const next={...args,runId:'other',attemptId:'b'};
  const measure=services.measureChecks;
  services.measureChecks=async(...params)=>{
    await assert.rejects(checkWork(lab,next,{...services,measureChecks:measure}),/parallel|running/);
    return measure(...params);
  };
  assert.equal((await checkWork(lab,args,services)).ok,true);
  services.measureChecks=measure;
  await assert.rejects(checkWork(lab,next,services),/progress/);
  writeFileSync(path.join(cwd,'src/csv.mjs'),'// integrated');
  assert.equal((await checkWork(lab,next,services)).ok,true);
});

test('過去の重大所見と未検証は別runの無関係な差分や別の担当の回答で消えない',async t=>{
  const {lab,args,services,cwd}=await fixture(t);
  const run=services.runRole;
  services.runRole=async(lab,q)=>{
    const r=await run(lab,q);
    if(q.role==='harness-reviewer')r.findings=[{severity:'major',location:'src/store.mjs',condition:'zero',impact:'loss',evidence:'read store'}];
    else {r.unverified=['CSV continuity'];r.incomplete=true;}
    return r;
  };
  assert.equal((await checkWork(lab,args,services)).ok,false);
  const retry=async id=>{
    writeFileSync(path.join(cwd,'src/csv.mjs'),'// unrelated '+id);
    return checkWork(lab,{...args,runId:'other',attemptId:id},services);
  };
  services.runRole=run;
  const missed=await retry('second');
  assert.equal(missed.ok,false);
  assert.equal(missed.problems.filter(x=>x.includes('持ち越し')).length,2);
  services.runRole=async(lab,q)=>({...await run(lab,q),resolutions:[{id:sha256('unrelated'),evidence:'other'}]});
  assert.equal((await retry('third')).ok,false);
  services.runRole=async(lab,q)=>({...await run(lab,q),resolutions:q.prior.map(({id})=>({id,evidence:'src/store.mjs and CSV tested with zero',status:'resolved'}))});
  assert.equal((await retry('fourth')).ok,true);
});

test('単独の未検証を引き継ぎ、後続試行の解決を先の判定に混ぜない',async t=>{
  const {standaloneResult}=await import('../scripts/lib/check-work.mjs');
  const {lab,services}=await fixture(t);
  const dir=path.join(lab.root,'control/.reviews/daily');
  const role='harness-qa';
  const record=async(attemptId,extra={})=>{
    const targetId=sha256(attemptId);
    reserveReviews(dir,{job:'daily',attemptId,role,progress:targetId,targetId});
    const r={...await services.runRole(lab,{workId:'daily',attemptId,role,targetId}),...extra};
    const snapshot=recordReview(dir,attemptId,r);
    return ()=>standaloneResult(dir,snapshot,r);
  };
  const first=await record('one',{incomplete:true,unverified:['not checked']});
  const second=await record('two',{resolutions:[]});
  assert.equal(second().ok,false);
  const third=await record('three',{resolutions:[{id:first().pending[0].id,status:'resolved',evidence:'test passed at store.mjs'}]});
  assert.equal(third().ok,true);
  assert.equal(second().ok,false);
  assert.equal(second().pending.length,1);
});
test('同じ実体の案件名の大小文字だけが変わった場合は保存済みの仕事IDを使う',async t=>{
  const {lab,cwd,args,services}=await fixture(t);
  assert.equal((await checkWork(lab,args,services)).ok,true);
  const next={...args,job:'DAILY',attemptId:'two'};
  writeFileSync(path.join(cwd,'src/csv.mjs'),'// integrated');
  const alternate=path.join(lab.root,'jobs','DAILY');
  if (existsSync(alternate)) {
    const summary=await checkWork(lab,next,services);
    assert.equal(summary.ok,true);
    assert.equal(summary.workId,'daily');
    assert.ok(summary.roles.every(r=>r.workId==='daily'));
  } else {
    mkdirSync(alternate);
    assert.throws(()=>reserveReviews(path.join(lab.root,'control/.reviews/daily'),{...next,lab,progress:sha256('x')}),/identity/);
  }
});

test('期限後に受領した単独の試行は成功とせず、確認できた重大所見を残す',async t=>{
  const {standaloneResult}=await import('../scripts/lib/check-work.mjs');
  const {lab,services}=await fixture(t);
  const dir=path.join(lab.root,'control/.reviews/daily');
  const role='harness-qa',attemptId='late',targetId=sha256('latest');
  const {work}=reserveReviews(dir,{job:'daily',attemptId,role,progress:targetId,targetId});
  work.deadline=work.start+60000;
  t.mock.timers.enable({apis:['Date'],now:work.deadline+1});
  writeFileSync(path.join(dir,'work.json'),JSON.stringify(work));
  const result=await services.runRole(lab,{role,attemptId,workId:'daily',targetId});
  result.findings=[{severity:'major',condition:'repro',location:'src/store.mjs'}];
  const snapshot=recordReview(dir,attemptId,result);
  assert.equal(snapshot.attempts[0].state,'stopped');
  assert.equal(standaloneResult(dir,snapshot,result).ok,false);
  assert.equal(standaloneResult(dir,snapshot,result).pending.length,1);
  const clean={...snapshot,attempts:[{...snapshot.attempts[0],receiptHash:undefined}]};
  assert.equal(standaloneResult(dir,clean,{...result,findings:[]}).ok,false);
});

test('期限切れの応答は新しい懸念を残せるが既存の残件を解消できない',async t=>{
  const {standaloneResult}=await import('../scripts/lib/check-work.mjs');
  const {lab,services}=await fixture(t);
  const dir=path.join(lab.root,'control/.reviews/daily');
  const role='harness-reviewer',job='daily';
  const start=attemptId=>reserveReviews(dir,{job,attemptId,role,progress:sha256(attemptId),targetId:sha256(attemptId)});
  const response=attemptId=>services.runRole(lab,{role,attemptId,workId:job,targetId:sha256(attemptId)});
  start('before');
  const before=await response('before');
  before.findings=[{severity:'major',condition:'zero',location:'src/store.mjs'}];
  recordReview(dir,'before',before);
  const {work,prior}=start('late');
  assert.equal(prior[role].length,1);
  work.deadline=work.start+60000;
  writeFileSync(path.join(dir,'work.json'),JSON.stringify(work));
  t.mock.timers.enable({apis:['Date'],now:work.deadline+1});
  const late=await response('late');
  late.resolutions=[{id:prior[role][0].id,status:'resolved',evidence:'checked store'}];
  late.unverified=['display'];late.incomplete=true;
  const snapshot=recordReview(dir,'late',late);
  const summary=standaloneResult(dir,snapshot,late);
  assert.equal(summary.ok,false);
  assert.deepEqual(summary.pending.map(x=>x.kind),['major','unverified']);
});

test('確認した隔離逸脱を記録し、次の担当と別runを起動しない',async t=>{
  for(const mode of ['marker','flag','throw']){
    const {lab,args,services}=await fixture(t);
    let starts=0;
    services.runRole=async()=>{
      starts++;
      const usage=[
        {threadId:'private-id',secret:'sensitive content',counts:{totalTokens:13,inputTokens:0,outputTokens:-1,
          reason:'sensitive content',reasoningOutputTokens:0.5,cacheWriteInputTokens:'33',cachedInputTokens:2**53}},
        {threadId:'child',counts:null},
        {threadId:'duplicate',counts:{totalTokens:5}},{threadId:'duplicate',counts:{totalTokens:4}},
      ];
      if(mode==='throw')throw Object.assign(new Error('sensitive content'),{isolationBreach:true,usage});
      return {verified:false,usage,problems:mode==='marker'?['隔離用の架空識別子が露出']:[],
        isolationBreach:mode==='flag',findings:['sensitive content']};
    };
    const summary=await checkWork(lab,args,services);
    assert.equal(summary.ok,false);
    assert.equal(starts,1);
    assert.equal(JSON.stringify(summary).includes('sensitive content'),false);
    const measured=[{threadId:null,counts:{inputTokens:0,totalTokens:13}},
      {threadId:null,counts:null},{threadId:null,counts:null}];
    assert.deepEqual(summary.usage[0].usage,measured);
    assert.equal(summary.usage[1].usage,null);
    assert.equal(JSON.stringify(summary).includes('private-id'),false);
    const saved=JSON.parse(readFileSync(path.join(lab.root,'control/.reviews/daily/a-harness-qa.json'),'utf8'));
    assert.deepEqual(saved.usage,measured);
    assert.equal(JSON.stringify(saved).includes('sensitive content'),false);
    const receipt=JSON.parse(readFileSync(path.join(lab.root,'control/cleanup-blocked.json'),'utf8'));
    assert.equal(receipt.reason,'isolation-breach');
    assert.ok(summary.problems.some(p=>p.includes('隔離逸脱')));
    await assert.rejects(checkWork(lab,{...args,runId:'other'},services),/isolation/);
    assert.equal(starts,1);
    const ledger=JSON.parse(readFileSync(path.join(lab.root,'control/.reviews/daily/work.json'),'utf8'));
    assert.ok(ledger.attempts.every(a=>a.state!=='running'));
  }
});
