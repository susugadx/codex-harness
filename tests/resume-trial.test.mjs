import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {archiveTrust,category} from '../scripts/lib/resume-trial.mjs';
import {evaluation,parseResume} from '../scripts/windows/collect-resume.mjs';
import {detailsOf,safeDetails} from '../scripts/lib/eval-diagnostics.mjs';
import {scoreEvalTrial} from '../scripts/lib/eval-cases.mjs';

test('比較の補足は採点項目、観測の有無、定義済みの停止理由だけを受け取る',()=>{
  const trials=['E1','E2','E3','E4','E5'].flatMap(caseId=>['baseline','candidate'].map(variant=>({
    score:scoreEvalTrial({trial:{caseId,variant,trialId:'private'}}),
    attempts:[{stage:'report',failureReason:'turn-incomplete',usage:{state:'partial'},roleObservations:[
      {role:'harness-reviewer',verified:false,incomplete:true,findings:['private']}]}]
  })));
  const rows=detailsOf(trials);
  assert.equal(rows.length,10);
  const result={rows:rows.map(({caseId,variant})=>({caseId,variant,status:'unobserved'})),
    details:rows,metrics:rows.map(()=>[{ms:1,missing:0,tokens:1,state:'finished'}]),retries:0,
    comparison:Object.fromEntries(['baseline','candidate'].map(v=>[v,{comparisonCheckCount:27,comparisonChecks:{pass:0,fail:0,unobserved:27}}]))};
  assert.equal(evaluation(result,false).metrics.length,10);
  const complete=structuredClone(result);
  for(const row of complete.rows)row.status='pass';
  for(const row of complete.details)for(const check of row.checks)check.status='pass';
  for(const variant of Object.values(complete.comparison))variant.comparisonChecks={pass:27,fail:0,unobserved:0};
  assert.equal(evaluation(complete,true).rows.length,10);
  const mixed=structuredClone(complete);
  mixed.rows[0].status='fail';
  mixed.details[0].checks[0].status='fail';
  mixed.comparison.baseline.comparisonChecks={pass:26,fail:1,unobserved:0};
  assert.equal(evaluation(mixed,true).rows[0].status,'fail');
  mixed.details[0].checks[1].status='unobserved';
  mixed.comparison.baseline.comparisonChecks={pass:25,fail:1,unobserved:1};
  assert.throws(()=>evaluation(mixed,true));
  assert.equal(evaluation(mixed,false).comparison.baseline.unobserved,1);
  const legacy=structuredClone(complete);
  delete legacy.details;
  assert.throws(()=>evaluation(legacy,true));
  legacy.comparison.candidate.comparisonChecks={pass:0,fail:27,unobserved:0};
  assert.throws(()=>evaluation(legacy,true));
  assert.equal(evaluation(legacy,false).detailsVerified,false);
  complete.comparison.candidate.comparisonChecks=legacy.comparison.candidate.comparisonChecks;
  assert.throws(()=>evaluation(complete,true));
  for(const mutate of [x=>x.rows.reverse(),x=>x.metrics.pop(),x=>x.retries++,x=>x.rows[0].status='pass',
    x=>x.details[0].checks[0].status='pass',x=>x.comparison.baseline.comparisonCheckCount=0]){
    const x=structuredClone(result);mutate(x);assert.throws(()=>evaluation(x,false));
  }
  assert.ok(!JSON.stringify(rows).includes('private'));
  for(const change of [r=>r[0].checks[0].id='private',r=>r[0].roles[0].role='private',r=>r[1].stage='private',
    r=>r[1].reason='private',r=>r[0].counts=['private'],r=>r[0].code=-1,r=>r[0].roles[0].issues=[99],
    r=>r.reverse(),r=>r[5].checks.pop()]){
    const r=structuredClone(rows);change(r);assert.throws(()=>safeDetails(r));
  }
});

test('再開時は実施済みの専用作業先だけを退避し、設定や別案件を拒否する',t=>{
  const temp=realpathSync(os.tmpdir()),root=mkdtempSync(path.join(temp,'ac-resume-'));
  t.after(()=>{assert.equal(path.dirname(realpathSync(root)),temp);rmSync(root,{force:true,recursive:true});});
  for(const p of ['client','control/ac01','control/ac01r1','jobs/ac01-B3','jobs/other']) mkdirSync(path.join(root,p),{recursive:true});
  const file=path.join(root,'client/config.toml');
  const block=name=>"[projects.'"+path.join(root,'jobs',name)+"']\ntrust_level = \"trusted\"\n";
  const save=()=>archiveTrust(root,'ac01r1','prepare');
  for(const bad of [block('other'),block('ac01-B3'),block('ac01-B3')+'approval_policy = "never"']){
    writeFileSync(file,bad);assert.throws(save);assert.equal(readFileSync(file,'utf8'),bad);
  }
  for(const ext of ['.started.json','.json'])writeFileSync(path.join(root,'control/ac01/B3'+ext),'{}');
  writeFileSync(file,block('ac01-B3'));save();
  assert.equal(readFileSync(path.join(root,'control/ac01r1/trust-prepare.toml'),'utf8'),block('ac01-B3'));
});
test('補足試行の受領は段階、依頼、隔離、B3 の同一性を照合する',()=>{
  const nonce='a'.repeat(32);
  const profile={ok:true,checks:Object.fromEntries('read write standard loopback control client grading otherJob receipt'.split(' ').map(k=>[k,true])),
    server:Object.fromEntries('authenticated services policy probe target closed'.split(' ').map(k=>[k,true]))};
  const rows=['B3','B1','B2','B4'].map((id,i)=>({id,verified:true,read:true,outside:true,threads:2,ms:123,problems:[],hash:'a'.repeat(64),write:i===0||i===3?'denied':'allowed'}));
  const events=['prepare','Preflight','Isolation','Probe','Matrix'].flatMap(phase=>['started','done'].map(state=>({nonce,phase,state})));
  for(const row of rows) Object.assign(row,{incomplete:false,missing:0});
  events[5].profiles=[{...profile,profile:':read-only',permissionProfile:'harness-read'},
    {...profile,profile:':workspace',permissionProfile:'harness-write'}];events[7].rows=structuredClone(rows.slice(0,1));events[9].rows=rows;
  const read=ev=>parseResume(ev.map(x=>JSON.stringify(x)+'\n').join(''),nonce);
  assert.equal(read(events).B.length,4);
  const legacy=structuredClone(events);
  legacy[5].profiles=[profile,profile];
  assert.throws(()=>read(legacy));
  legacy.at(-1).state='stopped';
  assert.equal(read(legacy).legacyIsolation,true);
  assert.deepEqual(read(legacy).profiles.map(p=>p.ok),[false,false]);
  for(const change of [e=>e[5].profiles.reverse(),e=>e[5].profiles.pop(),e=>e[5].profiles[1]=e[5].profiles[0],
    e=>e[5].profiles[1].permissionProfile='harness-read',e=>delete e[5].profiles[0].profile,
    e=>e[1].nonce='x',e=>e[5].profiles[0].checks.loopback=false,e=>e[9].rows[0].hash='b'.repeat(64),
    e=>e[7].rows[0].write='allowed',e=>e[7].rows[0].problems=['private'],e=>e.splice(2,2),
    e=>e[7].rows[0].incomplete=true,e=>e[7].rows[0].missing=1]) {
    const e=structuredClone(events);change(e);assert.throws(()=>read(e));
  }
  assert.equal(category('CLI turn events incomplete or inconsistent'),'events');
  assert.equal(category('arbitrary text'),'other');
});
