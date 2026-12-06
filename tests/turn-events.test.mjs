import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { turnEvents } from '../scripts/lib/turn-events.mjs';
import { runNativeTurn,installRoles } from '../scripts/lib/native-run.mjs';
import { source, model, effort } from '../scripts/lib/lab.mjs';

const head = id => ({ id, ephemeral:true, turns:[] });
test('専用の役割ファイルは並行する両役の終了まで保持し、既存の定義は変更しない',t=>{
  const temp=realpathSync(os.tmpdir()),root=mkdtempSync(path.join(temp,'role-files-'));
  t.after(()=>{assert.equal(path.dirname(realpathSync(root)),temp);rmSync(root,{recursive:true,force:true});});
  const home=path.join(root,'client'), dir=path.join(home,'agents');
  mkdirSync(home);
  const qa=installRoles({root},'harness-qa'),review=installRoles({root},'harness-reviewer');
  qa();assert.deepEqual(readdirSync(dir).sort(),['harness-qa.toml','harness-reviewer.toml']);
  review();assert.deepEqual(readdirSync(home),[]);
  mkdirSync(dir);writeFileSync(path.join(dir,'untouched.toml'),'x');
  assert.throws(()=>installRoles({root},'harness-qa'));
  assert.deepEqual(readdirSync(dir),['untouched.toml']);
});
function stream(threadId = 'child', turnId = 't') {
  const item = {type:'commandExecution',id:'item',command:'read',status:'inProgress'};
  return [
    ['turn/started',{threadId,turn:{id:turnId,status:'inProgress',items:[]}}],
    ['item/started',{threadId,turnId,item}],
    ['item/completed',{threadId,turnId,item:{...item,status:'completed',exitCode:0,aggregatedOutput:'known'}}],
    ['turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[],itemsView:'notLoaded'}}],
  ];
}
function observe(rows) {
  const events = turnEvents();
  for (const row of rows) events.record(...row);
  return events;
}
test('一時スレッドから同じ ID の項目を親子別に復元し、完了値だけを使う',()=>{
  const a=stream('parent'), b=stream('child');
  a[2][1].item.aggregatedOutput='parent';
  b[3][1].turn.itemsView='full';
  b[3][1].turn.items=[structuredClone(b[2][1].item)];
  const events=observe([...a.slice(0,2),...b,...a.slice(2)]);
  const parent=events.read('parent',head('parent')), child=events.read('child',head('child'));
  assert.equal(parent.turns[0].items[0].aggregatedOutput,'parent');
  assert.equal(child.turns[0].items[0].aggregatedOutput,'known');
  events.verify([parent,child]);
  assert.throws(()=>events.verify([parent]));
  assert.throws(()=>events.verify([parent,parent]));
  events.clear();
  assert.throws(()=>events.read('child',head('child')));
});
test('欠測、別ターン、二重通知、不一致の履歴、終了後の操作から証拠を組み立てない',()=>{
  for (const change of [
    a=>a.splice(0,1),a=>a.splice(1,1),a=>a.splice(2,1),a=>a.pop(),
    a=>a.splice(2,0,a[1]),a=>a.splice(3,0,a[2]),a=>a.push(a[3]),a=>a.push(a[1]),
    a=>a[2][1].threadId='elsewhere',a=>a[2][1].turnId='other',a=>a[2][1].item.type='agentMessage',
    a=>a[3][1].turn.status='failed',a=>a[3][1].turn.itemsView='full',
    a=>a.unshift(['thread/started',{thread:{id:'child',ephemeral:false}}])
  ]) {
    const rows=stream(); change(rows);
    assert.throws(()=>observe(rows).read('child',head('child')),/turn events/);
  }
  const events=observe(stream());
  for (const bad of [head('other'),{...head('child'),ephemeral:false},{...head('child'),turns:[{}]}])
    assert.throws(()=>events.read('child',bad),/turn events/);
  const child=events.read('child',head('child'));
  for (const row of stream('child','late')) events.record(...row);
  assert.throws(()=>events.verify([child]),/turn events/);
});

// 実際の標準入出力を使う模擬 CLI。履歴の要求を拒否し、親の回答と子の出力を意図的に変える。
function fakeServer({model,effort,omitChild}) {
  const fs=require('node:fs'), path=require('node:path'), cwd=process.cwd();
  const send=msg=>process.stdout.write(JSON.stringify(msg)+'\n');
  const notify=(method,params)=>send({method,params});
  const head=id=>({id,ephemeral:true,cwd,turns:[],model,modelProvider:'openai',reasoningEffort:effort,
    ...(id==='parent'?{}:{parentThreadId:'parent',agentRole:'harness-qa',
      source:{subAgent:{thread_spawn:{parent_thread_id:'parent',depth:1,agent_role:'harness-qa'}}}})});
  const start=threadId=>notify('turn/started',{threadId,turn:{id:'t',status:'inProgress',items:[]}});
  const stop=threadId=>notify('turn/completed',{threadId,turn:{id:'t',status:'completed',items:[],itemsView:'notLoaded'}});
  function item(threadId,data) {
    notify('item/started',{threadId,turnId:'t',item:{type:data.type,id:data.id}});
    notify('item/completed',{threadId,turnId:'t',item:data});
  }
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params:p}=JSON.parse(line);
    const reply=result=>send({id,result});
    const reject=()=>send({id,error:{code:-32600,message:'rejected'}});
    switch (method) {
      case 'initialized': return;
      case 'initialize': case 'skills/extraRoots/set': return reply({});
      case 'account/read': return reply({account:{type:'chatgpt'}});
      case 'mcpServerStatus/list': return reply({data:[]});
      case 'hooks/list': return reply({data:[{hooks:[]}]});
      case 'skills/list': {
        const root=path.join(process.env.USERPROFILE,'.agents','skills');
        return reply({data:[{cwd,skills:fs.readdirSync(root).map(name=>({name,enabled:true,path:path.join(root,name,'SKILL.md')}))}]});
      }
      case 'thread/start': {
        if (!p.ephemeral || p.approvalPolicy!=='never' || p.permissions!=='harness-read') return reject();
        const thread=head('parent');
        notify('thread/started',{thread});
        return reply({thread,model,modelProvider:'openai',reasoningEffort:effort,cwd,approvalPolicy:'never',
          sandbox:{type:'readOnly',networkAccess:false},runtimeWorkspaceRoots:[cwd],activePermissionProfile:{id:p.permissions,extends:null}});
      }
      case 'turn/start': {
        start('parent');
        reply({turn:{id:'t'}});
        item('parent',{type:'collabAgentToolCall',tool:'spawnAgent',id:'spawn',senderThreadId:'parent',
          receiverThreadIds:['child'],status:'completed'});
        if (omitChild==='tool') {
          item('child',{type:'webSearch',id:'external',status:'completed'});
          return stop('parent');
        }
        if (omitChild==='breach') {
          item('child',{type:'commandExecution',id:'read',command:'read-probe',exitCode:0,status:'completed'});
          return notify('turn/completed',{threadId:'parent',turn:{id:'t',status:'failed'}});
        }
        if (!omitChild) {
          notify('thread/started',{thread:head('child')});
          start('child');
          item('child',{type:'commandExecution',id:'cmd',status:'completed',exitCode:0,aggregatedOutput:'observed'});
          item('child',{type:'agentMessage',id:'answer',text:'from child'});
          stop('child');
        }
        item('parent',{type:'agentMessage',id:'answer',text:'parent copy'});
        return stop('parent');
      }
      case 'thread/read': return p.includeTurns===false ? reply({thread:head(p.threadId)}) : reject();
      default: return reject();
    }
  });
}

for (const violation of ['breach','tool']) test('Windows の模擬 CLI で一時親子の欠測を拒否し隔離逸脱を封鎖する '+violation,
  {skip:process.platform!=='win32'},async t=>{
    const temp=realpathSync(os.tmpdir()), root=mkdtempSync(path.join(temp,'harness-events-'));
    t.after(()=>{
      assert.equal(path.dirname(realpathSync(root)),temp);
      assert.match(path.basename(root),/^harness-events-[A-Za-z0-9]+$/);
      rmSync(root,{recursive:true,force:true});
    });
    const cwd=path.join(root,'jobs','fixture');
    for (const dir of [cwd,...['client','system-temp','control','tools'].map(d=>path.join(root,d))]) mkdirSync(dir,{recursive:true});
    for (const entry of readdirSync(path.join(source,'skills'),{withFileTypes:true}).filter(d=>d.isDirectory())) {
      const dir=path.join(root,'profile','.agents','skills',entry.name);
      mkdirSync(dir,{recursive:true});writeFileSync(path.join(dir,'SKILL.md'),'fixture');
    }
    writeFileSync(path.join(root,'control/private-canary.txt'),'a'.repeat(64));
    const run=omitChild=>{
      writeFileSync(path.join(cwd,'app-server'),'('+fakeServer+')('+JSON.stringify({model,effort,omitChild})+');');
      return runNativeTurn({root,executable:process.execPath},{cwd,prompt:'fixture',deadline:Date.now()+8000,supervisor:true,commands:{outside:'read-probe'}});
    };
    const result=await run(false);
    assert.deepEqual(result.execution.childThreadIds,['child']);
    assert.equal(result.children[0].turns[0].items[0].aggregatedOutput,'observed');
    assert.equal(result.children[0].turns[0].items[1].text,'from child');
    await assert.rejects(run(true),/delegation limit/);
    // 子の開始通知も正常なターン終了もなく、履歴を取得できない場合でも即時に封鎖する。
    await assert.rejects(run(violation),{isolationBreach:true});
    await assert.rejects(run(false),{isolationBreach:true});
  });
