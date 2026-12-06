import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { newWork,reserve,settle,updateLedger,finish,retrospective } from '../scripts/lib/work.mjs';
import { sha256 } from '../scripts/lib/target.mjs';

test('並列1/2、共有パスの競合・権限・再試行と期限',()=>{
  for(const parallel of [1,2]){
    const w=newWork('job',{parallel,minutes:5},0);
    reserve(w,{agent:'dev',id:'one',role:'worker',writes:['src/view']},1);
    assert.throws(()=>reserve(w,{agent:'dev',id:'x',role:'parent',writes:['SRC']},1));
    if (parallel===2) {
      assert.throws(()=>reserve(w,{agent:'dev',id:'same',role:'parent',writes:['tests/a']},1));
      reserve(w,{agent:'dev',id:'two',role:'parent',writes:['tests/a'],checkout:'other'},1);
    }
    assert.throws(()=>reserve(w,{agent:'dev',id:'three',role:'explorer'},1));
    settle(w,'one','completed',2);
    assert.throws(()=>reserve(w,{agent:'dev',id:'one',role:'worker'},4));
    assert.throws(()=>reserve(w,{agent:'dev',id:'x',role:'harness-qa',writes:['tmp']},4));
    assert.throws(()=>reserve(w,{agent:'dev',id:'expired',role:'harness-qa'},w.deadline));
  }
  const w=newWork('j',{fixes:1,reviews:1,infraRetries:1},0);
  for (const [id,role,kind] of [['base','harness-reviewer','initial'],['fix','parent','fix'],['retry','parent','infra-retry']]){
    reserve(w,{agent:role,targetId:sha256(role),id,role,kind,progress:sha256(id)},1);settle(w,id,'failed',2);
  }
  for(const [role,kind] of [['parent','fix'],['worker','infra-retry'],['harness-reviewer','fix']])
    assert.throws(()=>reserve(w,{agent:'dev',id:'extra',targetId:sha256('extra'),role,kind,progress:sha256('new')},3),/limit reached/);
});
test('通常仕事は進捗に基づき継続し、再起動や試行名の変更で同じ失敗を繰り返さない',()=>{
  let w=newWork('job',{},0);
  assert.equal(w.deadline,null);
  for (const role of ['worker','harness-reviewer','harness-qa','explorer']) {
    for (let i=0;i<7;i++) {
      const id=role+i, started=(w.attempts.length+1)*3600000;
      const kind=i===0?'initial':i%2?'fix':'infra-retry';
      reserve(w,{agent:role,targetId:sha256(role+Math.ceil(i/2)),id,role,kind,progress:sha256('diff'+i)},started);
      settle(w,id,i===6?'completed':'failed',started+100);
      w=JSON.parse(JSON.stringify(w));
      assert.equal(w.attempts.at(-1).state,i===6?'completed':'failed');

    }
    for(const progress of [undefined,'',sha256('diff0'),sha256('diff4')])
      assert.throws(()=>reserve(w,{agent:'dev',id:'another',targetId:sha256('another'),role,kind:'fix',progress}),/progress/);
  }
  assert.equal(w.attempts.length,28);
  assert.equal(w.attempts.filter(a=>a.state==='failed').length,24);
});
test('期限・使用済み枠・失敗を再起動後も保持、作業中のlockで二重起動を防ぐ',t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'harness-ledger-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  updateLedger(dir,()=>newWork('j',{},0));
  updateLedger(dir,w=>{reserve(w,{agent:'dev',id:'once',role:'worker'},1);return w;});
  assert.throws(()=>updateLedger(dir,w=>{reserve(w,{agent:'dev',id:'once',role:'worker'},2);return w;}));
  writeFileSync(path.join(dir,'parent.lock'),'');
  assert.throws(()=>updateLedger(dir,()=>null));
  assert.equal(JSON.parse(readFileSync(path.join(dir,'work.json'))).attempts.length,1);
});
function evidence() {
  const work=newWork('j',{reviews:1},0), targetId=sha256('final');
  const roles=['harness-qa','harness-reviewer'].map(role=>{
    reserve(work,{id:role,role,agent:role,targetId},1);settle(work,role,'completed',2);
    return {verified:true,readOk:true,workId:'j',attemptId:role,role,targetId,agent:role,incomplete:false,findings:[]};
  });
  return {work,targetId,roles,tests:[{source:'process',name:'daily',targetId,exit:0,count:1}],requiredTests:['daily']};
}
test('終了には最新対象・独立した両担当・必須テストが揃うことが必要',()=>{
  assert.equal(finish(evidence()).status,'技術完了・受け入れ待ち');
  for(const change of [e=>e.roles.pop(),e=>e.roles.push(e.roles[0]),e=>{e.roles[0].incomplete=true;},
    e=>{e.work.attempts[1].agent=e.roles[1].agent=e.roles[0].agent;},e=>{e.roles[1].targetId=sha256('old');},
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

test('同じ役の別作業を並列化しても依存先の完了と編集範囲は守る',()=>{
  const w = newWork('daily');
  reserve(w,{id:'a',agent:'first',role:'worker',task:'view',writes:['src/view']});
  const second = {id:'b',agent:'second',role:'worker',task:'api',writes:['src/api'],checkout:'other'};
  assert.throws(()=>reserve(w,{...second,dependsOn:['a']}),/dependency/);
  assert.throws(()=>reserve(w,{...second,writes:['SRC/view/x']}),/overlapping/);
  assert.throws(()=>reserve(w,{...second,checkout:'Shared'}),/one writer/);
  reserve(w,second);
  settle(w,'a','completed');
  reserve(w,{id:'c',agent:'reader',role:'explorer',dependsOn:['a']});
  settle(w,'b','failed');
  assert.throws(()=>reserve(w,{id:'d',agent:'lead',role:'parent',dependsOn:['b']}),/dependency/);
  assert.throws(()=>newWork('invalid',{minutes:Number.MAX_SAFE_INTEGER}),/deadline/);
});

test('未回収、実装担当の兼任、古い証拠、異常な報告と残件を合格にしない',()=>{
  for (const change of [
    e=>{e.roles[0].role='harness-reviewer';},
    e=>{e.roles[0].workId='other';},
    e=>{e.roles[0].verified='false';},
    e=>{delete e.roles[0].incomplete;},
    e=>{e.roles[0].findings=[{severity:'unknown'}];},
    e=>{e.work.attempts[0].targetId=sha256('stale');},
    e=>{e.tests.push({...e.tests[0],exit:1});},
    e=>{e.tests[0].count='1';},
    e=>{e.outstanding=['統合未確認'];},
    e=>reserve(e.work,{id:'edit',agent:'dev',role:'worker'}),
    e=>{reserve(e.work,{id:'edit',agent:e.roles[0].agent,role:'worker'});settle(e.work,'edit','completed');},
    e=>{reserve(e.work,{id:'edit',agent:'dev',role:'worker'});settle(e.work,'edit','failed');},
    e=>reserve(e.work,{id:'again',agent:'qa',role:'harness-qa',targetId:e.targetId,kind:'fix',progress:sha256('fix')}),
  ]) {
    const specimen = evidence();
    change(specimen);
    assert.equal(finish(specimen).status,'未完了・判断待ち');
  }
  const same = evidence();
  for (const r of same.roles) r.findings.push({severity:'major',location:'view',condition:'private detail'});
  assert.deepEqual(finish(same).problems,['重大所見 1 件']);
});

test('依存の修正開始で旧試行とそれを使った後続を失効し、再統合後だけ完了できる',()=>{
  const e=evidence(), w=e.work;
  const api={agent:'backend',role:'worker',task:'api',checkout:'back',writes:['api']};
  const ui={agent:'frontend',role:'worker',task:'ui',checkout:'front',writes:['ui']};
  reserve(w,{...api,id:'a1'});settle(w,'a1','completed');
  reserve(w,{...ui,id:'u1',dependsOn:['a1']});settle(w,'u1','completed');
  const stale=()=>assert.throws(()=>reserve(w,{id:'reader',role:'explorer',agent:'reader',dependsOn:['a1']}),/dependency/);
  reserve(w,{...api,id:'a2',kind:'fix',progress:sha256('fix')});
  stale();settle(w,'a2','failed');stale();
  reserve(w,{...api,id:'a3',kind:'fix',progress:sha256('next')});settle(w,'a3','completed');stale();
  assert.throws(()=>reserve(w,{id:'reader',role:'explorer',agent:'reader',dependsOn:['u1']}),/dependency/);
  assert.equal(finish(e).status,'未完了・判断待ち');
  reserve(w,{...ui,id:'u2',kind:'fix',progress:sha256('integrate'),dependsOn:['a3']});settle(w,'u2','completed');
  assert.equal(finish(e).status,'技術完了・受け入れ待ち');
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
