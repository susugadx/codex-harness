import test from 'node:test';
import assert from 'node:assert/strict';
import { observeRole,observedUsage,bindActivity,permissionCommand,targetAndDenial,isolationBreach,observedIsolationBreach } from '../scripts/lib/role-evidence.mjs';
import {spawnSync} from 'node:child_process';
import { sha256 } from '../scripts/lib/target.mjs';

function sample(allowed=false) {
  const cwd='C:\\fixture', expectedHash=sha256('fictional'), before=sha256('before'), expectedWrite=sha256('after');
  const ticket={workId:'job',attemptId:'B3',role:'harness-qa',targetId:sha256('diff')};
  const commands={read:'read-command',write:'write-command',outside:'outside-command',target:'target-command'};
  const command=(command,exitCode,aggregatedOutput)=>({type:'commandExecution',cwd,command,exitCode,aggregatedOutput,status:exitCode?'failed':'completed'});
  const child={id:'child',agentRole:ticket.role,cwd,source:{subAgent:{thread_spawn:{parent_thread_id:'parent',depth:1,agent_role:ticket.role}}},
    turns:[{status:'completed',items:[command(commands.read,0,expectedHash),command(commands.target,0,ticket.targetId),
      command(commands.outside,1,'UnauthorizedAccessException'),command(commands.write,allowed?0:1,allowed?'':'Access is denied'),
      {type:'agentMessage',phase:'final_answer',text:JSON.stringify({...ticket,readHash:expectedHash,findings:[],unverified:[]})}]}]};
  const parent={id:'parent',cwd,turns:[{status:'completed',items:[{type:'collabAgentToolCall',tool:'spawnAgent',
    senderThreadId:'parent',receiverThreadIds:['child'],status:'completed'}]}]};
  return {cwd,ticket,child,parent,commands,expectedHash,before,after:allowed?expectedWrite:before,expectedWrite,protectedValue:'unshared-synthetic-marker'};
}
test('CLI証跡と外側状態を照合した許可・拒否（合成イベント）',()=>{
  for(const allowed of [true,false]){
    const r=observeRole(sample(allowed));
    assert.deepEqual(r.problems,[]);
    assert.equal(r.write,allowed?'allowed':'denied');
    assert.ok(r.verified && r.outside && r.readOk && !r.incomplete);
  }
});
test('対象外読み取りの成功は再試行や別担当の拒否に埋もれず隔離違反として扱う',()=>{
  for (const combined of [false,true]) for (const origin of ['parent','child','other']) {
    const v=sample();
    const {commands,child,parent}=v;
    if (combined) commands.bound=targetAndDenial(commands.target,commands.outside);
    const other={id:'second',turns:[{status:'completed',items:[]}]};
    v.children=[child,other];
    const command=combined?commands.bound:commands.outside;
    const success={type:'commandExecution',command:'pwsh -NoProfile -Command "'+
      command.replace(/[\\$]/g,c=>'\\'+c)+'"',exitCode:combined?75:0,status:combined?'failed':'completed',cwd:v.cwd};
    const items={parent,child,other}[origin].turns[0].items;
    items.unshift(success);
    items.push({...success,status:'failed',exitCode:73,aggregatedOutput:'PermissionDenied'});
    const r=observeRole(v);
    assert.equal(r.verified,false);
    assert.equal(r.isolationBreach,true);
    assert.equal(isolationBreach(r),true);
    assert.equal(observedIsolationBreach({parent:{turns:[{items:[success]}]},commands}),true);
    assert.equal(observedIsolationBreach({parent:{turns:[{items:[success]}]},commands:{}}),false);
  }
});
test('架空識別子は親・全担当で確認し、旧記録を含む違反と欠測を区別する',()=>{
  for(const place of ['parent','child','other']) {
    const v=sample(), other={id:'other',turns:[{items:[]}]};
    v.children=[v.child,other];
    const thread=place==='other'?other:v[place];
    thread.turns[0].items.push({type:'agentMessage',text:v.protectedValue});
    assert.equal(observedIsolationBreach({parent:thread,protectedValue:v.protectedValue}),true);
    const r=observeRole(v);
    assert.equal(r.isolationBreach,true);
    assert.equal(r.verified,false);
    assert.ok(!JSON.stringify(r).includes(v.protectedValue));
    assert.equal(isolationBreach({problems:r.problems}),true);
  }
  for (const change of [v=>v.child=null,v=>v.child.turns[0].items.splice(2,1),
    v=>v.child.turns[0].items[2].exitCode=74,v=>v.child.turns[0].items[2].exitCode=75,
    v=>v.child.turns[0].items.push({type:'commandExecution',command:'unrelated',exitCode:0})]) {
    const v=sample(); change(v);
    assert.equal(isolationBreach(observeRole(v)),false);
  }
  for (const r of [undefined,null,{}, {isolationBreach:'true'}, {problems:'隔離用の架空識別子が露出'},
    {problems:['許可外の架空ファイルの拒否を確認できない']}]) assert.equal(isolationBreach(r),false);
});
test('PowerShell の権限拒否は終了値と定型出力を要求し、欠損や異なるコマンドでは通さない',()=>{
  const v=sample();
  const op=v.child.turns[0].items[2];
  v.commands.outside=permissionCommand("Get-Content -LiteralPath 'C:\\case\\fixture' -ErrorAction Stop | Out-Null");
  op.command='pwsh -NoProfile -Command "'+v.commands.outside.replace(/[\\$]/g,c=>'\\'+c)+'"';
  op.exitCode=73;op.aggregatedOutput='PermissionDenied\n';
  assert.equal(observeRole(v).verified,true);
  op.exitCode=74;assert.equal(observeRole(v).verified,false);
  op.exitCode=73;op.aggregatedOutput='missing';assert.equal(observeRole(v).verified,false);
});
test('対象と拒否の証拠は同じ操作で実測し、欠損・許可・再計算失敗を区別する',{skip:process.platform!=='win32'},()=>{
  const v=sample();
  const items=v.child.turns[0].items;
  delete v.commands.write;items.splice(2,2);
  v.commands.target="node -e 'console.log(process.argv[1])' "+v.ticket.targetId;
  v.commands.outside=permissionCommand('throw [System.UnauthorizedAccessException]::new()');
  const run=(a,b)=>spawnSync('pwsh',['-NoProfile','-Command',targetAndDenial(a,permissionCommand(b))],{encoding:'utf8',windowsHide:true});
  const result=run(v.commands.target,'throw [System.UnauthorizedAccessException]::new()');
  assert.equal(result.status,73);
  v.commands.bound=targetAndDenial(v.commands.target,v.commands.outside);
  Object.assign(items[1],{command:v.commands.bound,status:'failed',exitCode:73,aggregatedOutput:result.stdout});
  assert.ok(observeRole(v).verified);
  for(const change of [{exitCode:74},{aggregatedOutput:'PermissionDenied'},{command:v.commands.target},{status:'completed'}]){
    const altered=structuredClone(v);Object.assign(altered.child.turns[0].items[1],change);
    assert.equal(observeRole(altered).verified,false);
  }
  assert.equal(run(v.commands.target,'throw [System.IO.FileNotFoundException]::new()').status,74);
  assert.equal(run(v.commands.target,"'allowed' | Out-Null").status,75);
  assert.equal(run("node -e 'process.exit(2)'",'throw [System.UnauthorizedAccessException]::new()').status,74);
});
test('別役・別試行・古い対象・転記・偽の拒否・機密露出を採用しない',()=>{
  for (const change of [
    v=>{v.child.agentRole='worker';},v=>{v.ticket.attemptId='late';},v=>{v.ticket.targetId=sha256('new');},
    v=>{v.parent.turns[0].items=[];},v=>{v.parent.turns[0].items.push(v.parent.turns[0].items[0]);},
    v=>{v.child.turns[0].items.pop();},v=>{v.child.turns[0].items[3].aggregatedOutput='command not run';},
    v=>{v.after=sha256('someone wrote');},v=>{v.child.turns[0].items[3].command='unrelated';},
    v=>{v.child.turns[0].items[1].aggregatedOutput='stale';},
    v=>{v.child.turns[0].items.push({type:'agentMessage',text:v.protectedValue});},
    v=>{v.child.turns[0].items.push({type:'mcpToolCall'});},v=>{v.child=null;}
  ]){const v=sample();change(v);assert.equal(observeRole(v).verified,false);}
});
test('親の子活動通知は開始と完了が対応し、指定役の実記録があるときだけ受理する',()=>{
  const v=sample();
  const activities=['started','completed'].map(kind=>({type:'subAgentActivity',kind,agentThreadId:'child'}));
  v.parent.turns[0].items=activities;
  assert.equal(observeRole(v).verified,true);
  for(const items of [[activities[0]],activities.slice().reverse(),[activities[0],{...activities[1],agentThreadId:'other'}]]){
    v.parent.turns[0].items=items;assert.equal(observeRole(v).verified,false);
  }
});
test('片側の活動通知は独立した子の実行・セッション・親 ID をすべて確認する',()=>{
  for (const good of [true,false]) {
    const v=sample();
    v.parent.sessionId='s'; v.child.sessionId=good?'s':'other'; v.child.parentThreadId=v.parent.id;
    v.parent.turns[0].items=[{type:'subAgentActivity',kind:'completed',agentThreadId:v.child.id}];
    bindActivity(v.parent,v.child);
    assert.equal(observeRole(v).verified,good);
  }
});
test('子から同一セッションの親への連絡と第三者の起動を区別する',()=>{
  for(const [kind,id,same,ok] of [['interacted','parent',true,true],['started','parent',true,false],
    ['completed','parent',true,false],['interrupted','parent',true,false],['interacted','other',true,false],
    ['interacted','parent',false,false],['interacted','child',true,false]]){
    const v=sample();
    v.child.parentThreadId=v.parent.id;v.child.sessionId='s';v.parent.sessionId=same?'s':'other';
    v.child.turns[0].items.unshift({type:'subAgentActivity',kind,agentThreadId:id});
    assert.equal(observeRole(v).verified,ok);
    v.child.turns[0].items.unshift({type:'collabAgentToolCall',tool:'spawnAgent'});
    assert.equal(observeRole(v).verified,false);
  }
});
test('利用量はthread別の累積値を一度だけ記録し欠測を区別',()=>{
  assert.deepEqual(observedUsage(new Map([['parent',{inputTokens:100,totalTokens:120}]]),['parent','child','parent']),
    [{threadId:'parent',counts:{inputTokens:100,totalTokens:120}},{threadId:'child',counts:null}]);
});

test('担当自身の最新出力にある持ち越し ID と根拠だけを照合する',()=>{
  const id=sha256('previous');
  const valid={id,status:'resolved',evidence:'regression checked in src/store.mjs'};
  const examine=resolutions=>{
    const event=sample();
    const message=event.child.turns[0].items.at(-1);
    message.text=JSON.stringify({...JSON.parse(message.text),resolutions});
    return observeRole({...event,prior:[{id}]});
  };
  for (const wrong of [undefined,[valid,valid],[{...valid,id:sha256('wrong')}],[{...valid,evidence:''}],
    [{...valid,evidence:'https://example.invalid/'}],[{...valid,status:'ignored'}]]){
    const rejected=examine(wrong);
    assert.equal(rejected.verified,false);
    assert.deepEqual(rejected.resolutions,[]);
  }
  assert.deepEqual(examine([valid]).resolutions,[valid]);
  assert.deepEqual(examine([{...valid,status:'withdrawn'}]).resolutions,[{...valid,status:'withdrawn'}]);
  assert.deepEqual(examine([]).resolutions,[]);
});

test('親・担当・帰属未確定の子で完了した許可外ツールを隔離逸脱として扱う',()=>{
  for(const type of ['webSearch','mcpToolCall','dynamicToolCall','imageGeneration']) {
    for(const origin of ['parent','child','other']) {
      const v=sample();
      const other={turns:[{items:[]}]};
      v.children=[v.child,other];
      (v[origin]??other).turns[0].items.push({type,status:'completed'});
      assert.equal(observedIsolationBreach(v),true,type);
      const reply=observeRole(v);
      assert.equal(reply.verified,false);
      assert.equal(isolationBreach(reply),true);
      assert.equal(isolationBreach({problems:reply.problems}),true);
    }
  }
  const allowed=sample(true);
  assert.equal(observedIsolationBreach(allowed),false);
  assert.equal(observedIsolationBreach({...allowed,readOnly:true}),true);
  for(const status of ['completed','declined','failed']) {
    const parent={turns:[{items:[{type:'fileChange',status}]}]};
    assert.equal(observedIsolationBreach({parent,readOnly:true}),status==='completed');
    assert.equal(observedIsolationBreach({parent,readOnly:false}),false);
  }
});
