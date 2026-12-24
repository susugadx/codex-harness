import test from 'node:test';
import assert from 'node:assert/strict';
import { newWork, reserve, settle, type Reservation } from '../scripts/lib/work.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import type { CheckRole, Contributor } from '../scripts/lib/work-trials.mjs';

type Request = Reservation & ({ role: CheckRole; targetId: string } | { role: Contributor });

test('明示した最後のレビュー枠は必須の全体検査に残す',()=>{
  const w=newWork('one',{reviews:1});
  const main={id:'full',agent:'reviewer',role:'harness-reviewer',targetId:sha256('target')} satisfies Request;
  const part={...main,id:'part',agent:'extra',task:'security'} satisfies Request;
  assert.throws(()=>reserve(w,part),/limit reached/);
  assert.equal(w.attempts.length,0);
  reserve(w,main);
  assert.throws(()=>reserve(w,part),/limit reached/);
  const two=newWork('two',{reviews:2,parallel:3});
  reserve(two,part);
  assert.throws(()=>reserve(two,{...part,id:'another',task:'api',agent:'another'}),/limit reached/);
  reserve(two,main);
  for (const state of ['completed','failed'] as const) {
    const job=newWork('limited',{reviews:2,infraRetries:0});
    reserve(job,main);
    settle(job,main.id,state);
    assert.throws(()=>reserve(job,{...part,targetId:sha256('new')}),/limit reached/);
    if (state==='failed') assert.throws(()=>reserve(job,part),/limit reached/);
    else reserve(job,part);
  }
});

test('検査中に依存が更新されたら古い全体検査では枠を解放しない',()=>{
  const w=newWork('stale',{reviews:2,parallel:3});
  const input={role:'explorer',id:'input',agent:'source'} satisfies Request;
  const full={role:'harness-reviewer',id:'full',agent:'reviewer',targetId:sha256('t'),dependsOn:['input']} satisfies Request;
  reserve(w,input);
  settle(w,input.id,'completed');
  reserve(w,full);
  reserve(w,{...input,id:'update',kind:'fix',progress:sha256('changed')});
  settle(w,'update','completed');
  const extra={...full,agent:'extra',id:'part',task:'edge',dependsOn:['update']} satisfies Request;
  assert.throws(()=>reserve(w,extra),/limit reached/);
  settle(w,full.id,'completed');
  assert.throws(()=>reserve(w,extra),/limit reached/);
  reserve(w,{...full,id:'fresh',kind:'fix',progress:sha256('new input'),dependsOn:['update']});
  assert.equal(w.attempts.at(-1)?.id,'fresh');
});

test('今回の追加検査の再予約で失効する依存も枠の判定に反映する',()=>{
  for (const running of [true,false]) {
    const w=newWork('replace',{reviews:3});
    const full={role:'harness-reviewer',id:'full',agent:'reviewer',targetId:sha256('t')} satisfies Request;
    const extra={...full,agent:'extra',id:'part',task:'edge'} satisfies Request;
    reserve(w,extra);
    settle(w,extra.id,'completed');
    reserve(w,{...full,dependsOn:[extra.id]});
    if (!running) settle(w,full.id,'completed');
    assert.throws(()=>reserve(w,{...extra,id:'replace',kind:'fix',progress:sha256('fix')}),/limit reached/);
    // 独立した別作業は全体検査の依存を失効させない。
    reserve(w,{...extra,id:'other',task:'other',agent:'third'});
  }
});

test('追加検査の更新で失効する他の分担分にも再検査枠を残す',()=>{
  for (const role of ['harness-reviewer','harness-qa'] as const) {
    const main={id:'main',role,agent:'core',targetId:sha256('t')} satisfies Request;
    const a={...main,id:'a',task:'api',agent:'first'} satisfies Request;
    const b={...main,id:'b',task:'view',agent:'second',dependsOn:['a']} satisfies Request;
    for (const extra of [0,1]) {
      const w=newWork('chain',{reviews:4+extra,fixes:1+extra});
      for (const req of [main,a,b]) { reserve(w,req); settle(w,req.id,'completed'); }
      const update={...a,id:'new',kind:'fix',progress:sha256('change')} satisfies Request;
      if (!extra) {
        assert.throws(()=>reserve(w,update),/limit reached/);
        assert.equal(w.attempts.length,3);
      } else {
        reserve(w,update);
        settle(w,'new','completed');
        reserve(w,{...b,id:'fresh',kind:'fix',dependsOn:['new'],progress:sha256('new input')});
      }
    }
  }
});

test('検査役をまたいだ依存でも更新前に両方の残り枠を照合する',()=>{
  for (const first of ['harness-reviewer','harness-qa'] as const) {
    const next=first==='harness-qa'?'harness-reviewer':'harness-qa';
    const w=newWork('mixed',{reviews:first==='harness-qa'?1:2,fixes:first==='harness-qa'?1:0});
    const a={id:'a',agent:'one',role:first,targetId:sha256('same')} satisfies Request;
    reserve(w,a);settle(w,'a','completed');
    reserve(w,{...a,id:'b',agent:'two',role:next,dependsOn:['a']});settle(w,'b','completed');
    assert.throws(()=>reserve(w,{...a,id:'changed',kind:'fix',progress:sha256('update')}),/limit reached/);
  }
});

test('調査の再予約でも失効する検査の残枠が必要、無関係な作業には不要',()=>{
  const w=newWork('refresh',{reviews:2});
  const source={id:'input',agent:'source',role:'explorer'} satisfies Request;
  const review={role:'harness-reviewer',id:'main',agent:'full',targetId:sha256('t')} satisfies Request;
  for (const item of [source,review,{...review,task:'detail',id:'detail',agent:'second',dependsOn:['input']}]) {
    reserve(w,item);settle(w,item.id,'completed');
  }
  const update={...source,id:'new',kind:'fix',progress:sha256('update')} satisfies Request;
  assert.throws(()=>reserve(w,update),/review limit reached/);
  reserve(w,{...source,task:'other',id:'unrelated'});
});

test('検査対象を変えた障害再試行を拒否し、元の対象に最後の枠を残す',()=>{
  const w=newWork('retry',{infraRetries:1});
  const qa={role:'harness-qa',id:'first',agent:'qa',targetId:sha256('original')} satisfies Request;
  reserve(w,qa);
  settle(w,qa.id,'failed');
  const retry={...qa,id:'retry',agent:'next',kind:'infra-retry',progress:sha256('recovered')} satisfies Request;
  assert.throws(()=>reserve(w,{...retry,targetId:sha256('other')}),/same target/);
  assert.equal(w.attempts.length,1);
  reserve(w,retry);
});

test('同じ対象の障害再試行は追加担当と必須担当の通常枠を塞がない',()=>{
  for (const state of ['stopped','failed'] as const) {
    const w=newWork('retry',{reviews:2,infraRetries:1});
    const extra={role:'harness-reviewer',id:'part',task:'part',agent:'extra',targetId:sha256('t')} satisfies Request;
    reserve(w,extra);settle(w,'part',state);
    reserve(w,{role:'harness-qa',id:'qa',agent:'qa',targetId:extra.targetId});
    reserve(w,{role:extra.role,id:'main',agent:'review',targetId:extra.targetId});
    settle(w,'main','completed');
    reserve(w,{...extra,id:'retry',kind:'infra-retry',progress:sha256('recovered'),dependsOn:['main']});
  }
});

test('役をまたいで障害枠を二重に使わず、無関係な予約は妨げない',()=>{
  const targetId=sha256('same');
  const qa={role:'harness-qa',id:'qa',agent:'qa',targetId} satisfies Request;
  const rev={role:'harness-reviewer',id:'review',agent:'review',targetId} satisfies Request;
  const w=newWork('shared',{reviews:2,fixes:0,infraRetries:1});
  reserve(w,qa);settle(w,'qa','failed');
  reserve(w,rev);settle(w,'review','stopped');
  const extra={...rev,id:'extra',agent:'extra',task:'security'} satisfies Request;
  assert.throws(()=>reserve(w,extra),/limit reached/);
  reserve(w,{...qa,id:'restored',kind:'infra-retry',progress:sha256('tool fixed')});
  settle(w,'restored','completed');
  reserve(w,{...rev,id:'updated',kind:'fix',progress:sha256('review again')});
  const other=newWork('unrelated',{reviews:1,infraRetries:0});
  reserve(other,rev);settle(other,'review','failed');
  reserve(other,qa);
});

test('調査交代後に同じ対象で全レビューを揃える枠を数える',()=>{
  for (const reviews of [6,7]) {
    const w=newWork('mixed',{reviews});
    const input={id:'input',agent:'research',role:'explorer'} satisfies Request;
    const run=(a: Request)=>{reserve(w,a);settle(w,a.id,'completed');};
    run(input);
    for (const [i,task] of ['harness-reviewer','a','b','c'].entries()) {
      run({role:'harness-reviewer',id:task,agent:task,task,targetId:sha256(i<2?'A':'B'),
        dependsOn:i%2?['input']:[]});
    }
    const change={...input,id:'new',kind:'fix',progress:sha256('changed')} satisfies Request;
    if (reviews===6) assert.throws(()=>reserve(w,change),/limit reached/);
    else run(change);
  }
});

test('調査から実装を経て失効する分担検査は実装の修正枠も必要',()=>{
  for (const fixes of [0,1]) {
    const w=newWork('implementation',{reviews:3,fixes});
    const run=(a: Request)=>{reserve(w,a);settle(w,a.id,'completed');};
    const input={role:'explorer',id:'input',agent:'research'} satisfies Request;
    const code={role:'worker',id:'code',agent:'dev',dependsOn:['input'],writes:['src']} satisfies Request;
    const review={role:'harness-reviewer',id:'main',agent:'full',targetId:sha256('t')} satisfies Request;
    const part={...review,task:'detail',id:'part',agent:'other',dependsOn:['code']} satisfies Request;
    for (const a of [input,code,review,part]) run(a);
    const change={...input,id:'new',kind:'fix',progress:sha256('changed')} satisfies Request;
    if (fixes===0) assert.throws(()=>reserve(w,change),/limit reached/);
    else {
      run(change);
      run({...code,id:'rebuild',kind:'fix',progress:sha256('rebuild'),dependsOn:['new']});
      run({...part,id:'again',kind:'fix',progress:sha256('again'),dependsOn:['rebuild']});
    }
  }
});
