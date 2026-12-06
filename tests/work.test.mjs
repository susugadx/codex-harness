import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { newWork,reserve,settle,updateLedger,finish,retrospective,operationDeadline,reviewProgress } from '../scripts/lib/work.mjs';
import { sha256 } from '../scripts/lib/target.mjs';

test('並列1/2、共有パスの競合・権限・再試行と期限',()=>{
  for(const parallel of [1,2]){
    const w=newWork('job',{parallel,minutes:5},0);
    reserve(w,{id:'one',role:'worker',writes:['src/view']},1);
    assert.throws(()=>reserve(w,{id:'x',role:'parent',writes:['SRC']},1));
    if (parallel===2) {
      assert.throws(()=>reserve(w,{id:'same',role:'parent',writes:['tests/a']},1));
      reserve(w,{id:'two',role:'parent',writes:['tests/a'],checkout:'other'},1);
    }
    assert.throws(()=>reserve(w,{id:'three',role:'explorer'},1));
    settle(w,'one','completed',2);
    assert.throws(()=>reserve(w,{id:'one',role:'worker'},4));
    assert.throws(()=>reserve(w,{id:'x',role:'harness-qa',writes:['tmp']},4));
    assert.throws(()=>reserve(w,{id:'expired',role:'harness-qa'},w.deadline));
  }
  const w=newWork('j',{fixes:1,reviews:1,infraRetries:1},0);
  for (const [id,role,kind] of [['base','harness-reviewer','initial'],['fix','parent','fix'],['retry','parent','infra-retry']]){
    reserve(w,{id,role,kind,targetId:sha256(role),progress:sha256(id)},1);settle(w,id,'failed',2);
  }
  for(const [role,kind] of [['parent','fix'],['worker','infra-retry'],['harness-reviewer','fix']])
    assert.throws(()=>reserve(w,{id:'extra',role,kind,progress:sha256('new')},3),/limit reached/);
});
test('通常仕事は進捗に基づき継続し、再起動や試行名の変更で同じ失敗を繰り返さない',()=>{
  let w=newWork('job',{},0);
  assert.equal(w.deadline,null);
  for (const role of ['worker','harness-reviewer','harness-qa','explorer']) {
    for (let i=0;i<7;i++) {
      const id=role+i, started=(w.attempts.length+1)*3600000;
      const kind=i===0?'initial':i%2?'fix':'infra-retry';
      reserve(w,{id,role,kind,targetId:sha256(role+Math.ceil(i/2)),progress:sha256('diff'+i)},started);
      settle(w,id,i===6?'completed':'failed',started+100);
      w=JSON.parse(JSON.stringify(w));
      assert.equal(w.attempts.at(-1).state,i===6?'completed':'failed');
      assert.ok(operationDeadline(w,started)>started);
    }
    for(const progress of [undefined,'',sha256('diff0'),sha256('diff4')])
      assert.throws(()=>reserve(w,{id:'another',role,kind:'fix',progress}),/progress/);
  }
  assert.equal(w.attempts.length,28);
  assert.equal(w.attempts.filter(a=>a.state==='failed').length,24);
});
test('個別の監視期限は有限。明示した期限と旧台帳の制限は維持する',()=>{
  const legacy={workId:'j',budget:{parallel:2,fixes:2,reviews:2,infraRetries:1,minutes:30},start:0,deadline:1800000,attempts:[]};
  assert.equal(operationDeadline(legacy,1234),legacy.deadline);
  assert.throws(()=>reserve(legacy,{id:'new',role:'worker'},1800001),/deadline/);
  assert.throws(()=>operationDeadline({...legacy,deadline:null}),/deadline/);
  assert.throws(()=>newWork('invalid',{minutes:Number.MAX_SAFE_INTEGER}),/deadline/);
  assert.ok(Number.isSafeInteger(operationDeadline(newWork('j'))));
  const lab={release:sha256('v1'),cliSha256:sha256('cli')};
  const digest=reviewProgress(lab,sha256('target'));
  assert.notEqual(digest,reviewProgress({...lab,release:sha256('v2')},sha256('target')));
  assert.notEqual(digest,reviewProgress({...lab,cliSha256:sha256('v2')},sha256('target')));
});
test('期限・使用済み枠・失敗を再起動後も保持、作業中のlockで二重起動を防ぐ',t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'harness-ledger-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  updateLedger(dir,()=>newWork('j',{},0));
  updateLedger(dir,w=>{reserve(w,{id:'once',role:'worker'},1);return w;});
  assert.throws(()=>updateLedger(dir,w=>{reserve(w,{id:'once',role:'worker'},2);return w;}));
  writeFileSync(path.join(dir,'parent.lock'),'');
  assert.throws(()=>updateLedger(dir,()=>null));
  assert.equal(JSON.parse(readFileSync(path.join(dir,'work.json'))).attempts.length,1);
});
function evidence() {
  const work=newWork('j',{reviews:1},0), targetId=sha256('final');
  const roles=['harness-qa','harness-reviewer'].map(role=>{
    reserve(work,{id:role,role},1);settle(work,role,'completed',2);
    return {verified:true,readOk:true,childResultHash:sha256(role),workId:'j',attemptId:role,role,targetId,parentId:'p-'+role,childId:'c-'+role,incomplete:false,findings:[]};
  });
  return {work,targetId,roles,tests:[{source:'process',name:'daily',targetId,exit:0,count:1}],requiredTests:['daily']};
}
test('終了には最新対象・独立した両担当・必須テストが揃うことが必要',()=>{
  assert.equal(finish(evidence()).status,'技術完了・受け入れ待ち');
  for(const change of [e=>e.roles.pop(),e=>e.roles.push(e.roles[0]),e=>{e.roles[0].incomplete=true;},
    e=>{e.roles[1].parentId=e.roles[0].parentId;},e=>{e.roles[1].targetId=sha256('old');},
    e=>{e.roles[1].findings=[{severity:'major',condition:'CSV',location:'view'}];},
    e=>{e.tests[0].count=0;},e=>{e.tests[0].exit=1;},e=>{e.tests[0].source='self';}]){
    const x=evidence();change(x);const result=finish(x);assert.equal(result.status,'未完了・判断待ち');assert.ok(result.resume);
  }
});
test('振り返りは同一の根拠をまとめ、重大な未解決・根拠なしを候補に転じない',()=>{
  const a={cause:'CSV omission',impact:'rework',proposal:'test both consumers',measure:'E2',evidence:['qa:1']};
  assert.deepEqual(retrospective([{...a,evidence:[]},{...a,unresolvedMajor:true}]),[]);
  const result=retrospective([a,{...a,evidence:['review:2','qa:1']}]);
  assert.equal(result.length,1);assert.deepEqual(result[0].evidence,['qa:1','review:2']);
});

test('通常の再レビューをインフラ再試行として数えない',()=>{
  const w=newWork('job',{reviews:1});
  const base={role:'harness-reviewer',agent:'independent',targetId:sha256('job')};
  const retry={...base,id:'again',kind:'infra-retry',progress:sha256('changed')};
  assert.throws(()=>reserve(w,retry),/unsuccessful/);
  reserve(w,{...base,id:'review'});settle(w,'review','completed');
  assert.throws(()=>reserve(w,retry),/unsuccessful|limit reached/);
  assert.throws(()=>reserve(w,{...retry,kind:'fix'}),/limit reached/);
});

test('対象を更新した後に旧対象の通信失敗を流用できない',()=>{
  const w=newWork('job');
  const base={role:'harness-reviewer',targetId:sha256('A')};
  reserve(w,{...base,id:'first'});settle(w,'first','failed');
  const retry={...base,id:'again',kind:'infra-retry',progress:sha256('recovered')};
  for(const targetId of [sha256('B'),undefined])
    assert.throws(()=>reserve(w,{...retry,targetId}),/same target/);
  reserve(w,retry);
  assert.equal(w.attempts.at(-1).targetId,base.targetId);
});
