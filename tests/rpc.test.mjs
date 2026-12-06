import { rm } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCodex } from '../scripts/lib/codex-rpc.mjs';
import { preflight, blockIsolation, finishNativeTurn } from '../scripts/lib/native-run.mjs';

// 親の先行終了を模擬した子が短時間 cwd を保持する。Windows が解放した後に片付ける。
function removeFixture(dir) {
  assert.equal(path.dirname(dir),os.tmpdir());
  assert.match(path.basename(dir),/^harness-rpc-(?:lab-)?[A-Za-z0-9]+$/);
  return rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:150});
}
// Node receives "app-server" as a script name when acting as the dummy executable.
function open(t, ttl, idleMs, inspectItem) {
  const cwd=mkdtempSync(path.join(os.tmpdir(),'harness-rpc-'));
  t.after(()=>removeFixture(cwd));
  writeFileSync(path.join(cwd,'app-server'),[
    "const line=require('node:readline').createInterface({input:process.stdin});",
    "const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');",
    "line.on('line',s=>{const m=JSON.parse(s);",
    "if(m.method==='initialize')send({id:m.id,result:{}});",
    "if(m.method==='batch')process.stdout.write(m.params.map(v=>JSON.stringify(v)).join('\\n')+'\\n');",
    "if(m.method==='emit'){for(const row of m.params)send(row);send({id:m.id,result:{}});}",
    "if(m.method==='pid')send({id:m.id,result:process.pid});",
    "if(m.method==='early'){const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{}, 2300)'],{stdio:'ignore',cwd:require('node:os').tmpdir()});c.unref();send({id:m.id,result:c.pid});setTimeout(()=>process.exit(0),40);}",
    "if(m.method==='grandchild'){const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},30000)'],{stdio:'ignore'});send({id:m.id,result:c.pid});}",
    "if(m.method==='exercise'){send({id:m.id,result:{}});send({id:'challenge',method:'item/commandExecution/requestApproval',params:{}});}",
    "if(m.id==='challenge' && m.error){send({method:'thread/tokenUsage/updated',params:{threadId:'x',tokenUsage:{total:{inputTokens:3}}}});",
    "send({method:'turn/completed',params:{threadId:'x',turn:{id:'a',status:'completed'}}});}",
    "if(m.method==='bad')process.stdout.write('non-json\\n');});"
  ].join('\n'));
  return openCodex({executable:process.execPath,cwd,env:process.env,config:[],inspectItem,deadline:ttl===null?null:Date.now()+ttl,idleMs});
}
test('進捗だけが無応答監視を更新し、雑音や重複は延ばさず、明示期限を超えない',async t=>{
  const idle=30*60000;
  const start={method:'turn/started',params:{threadId:'p',turn:{id:'t',status:'inProgress'}}};
  const item={threadId:'p',turnId:'t',item:{type:'agentMessage',id:'item'}};
  const complete={method:'item/completed',params:item};
  const noise={method:'thread/tokenUsage/updated',params:{threadId:'p',tokenUsage:{total:{inputTokens:3}}}};
  for (const hard of [null,2*idle]) {
    t.mock.timers.enable({apis:['Date','setTimeout'],now:120000000});
    const rpc=open(t,hard,idle);
    try {
      await rpc.initialize();
      t.mock.timers.tick(idle-1000);
      await rpc.call('emit',[start]);
      t.mock.timers.tick(idle-1000);
      await rpc.call('emit',[{method:'item/started',params:item},complete]);
      if (hard===null) {
        t.mock.timers.tick(idle-1000);
        await rpc.call('emit',[noise,complete]);
        t.mock.timers.tick(1001);
      } else t.mock.timers.tick(2001);
      await assert.rejects(rpc.call('pid',{}),/deadline/);
    } finally {
      t.mock.timers.reset();
      await rpc.close();
    }
  }
});
test('固定パイプで承認要求を拒否し、利用量と完了を回収する（模擬CLI）',async t=>{
  const rpc=open(t,5000);
  try {
    await rpc.initialize();await rpc.call('exercise',{});
    assert.equal(await rpc.waitTurn('x','a'),'completed');
    assert.equal(rpc.usage.get('x').inputTokens,3);
  } finally { await rpc.close(); }
});

test('親CLIが先に終了した場合も子孫の回収を確認するか、未確認を返す', async t => {
  const rpc = open(t, 6000);
  await rpc.initialize();
  const descendant = await rpc.call('early', {});
  await assert.rejects(rpc.waitTurn('closed', 'closed'), /closed/);
  if (process.platform === 'win32') {
    await assert.rejects(rpc.close(), /cleanup unconfirmed/);
    await assert.rejects(rpc.close(), /cleanup unconfirmed/);
  } else {
    await rpc.close();
    try {
      process.kill(descendant, 0);
      assert.equal(process.platform, 'linux');
      assert.match(readFileSync('/proc/' + descendant + '/stat', 'utf8'), /\) Z /);
    } catch (e) { if (!['ESRCH', 'ENOENT'].includes(e.code)) throw e; }
  }
});

test('Windowsで親先行終了の記録が残り、同じlabの次回起動を封鎖する', { skip: process.platform !== 'win32' }, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'harness-rpc-lab-'));
  t.after(()=>removeFixture(root));
  for (const dir of ['jobs', 'control', 'profile', 'client', 'system-temp']) mkdirSync(path.join(root, dir));
  const visits = path.join(root, 'jobs', 'visits.txt');
  writeFileSync(path.join(root, 'jobs', 'app-server'), [
    "require('node:fs').appendFileSync('visits.txt','1');",
    "const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{}, 1800)'],{stdio:'ignore',cwd:require('node:os').tmpdir()});",
    "require('node:fs').writeFileSync('child.pid',String(c.pid));c.unref(); process.exit(0);",
  ].join('\n'));
  const lab = { root, executable: process.execPath };
  await assert.rejects(preflight(lab), /cleanup unverified/);
  assert.equal(JSON.parse(readFileSync(path.join(root, 'control/cleanup-blocked.json'))).reason, 'cleanup-unconfirmed');
  await assert.rejects(preflight(lab), /cleanup unverified/);
  assert.equal(readFileSync(visits, 'utf8'), '1');
  // 実際の回収不能判定後、模擬子プロセスの自然終了を確認してから cwd を片付ける。
  const child = Number(readFileSync(path.join(root,'jobs','child.pid'),'utf8'));
  const until = Date.now()+10000;
  while (true) {
    try { process.kill(child,0); }
    catch (error) { if (error.code==='ESRCH') break; throw error; }
    assert.ok(Date.now()<until,'fixture child did not exit');
    await new Promise(resolve=>setTimeout(resolve,50));
  }
});
test('不正フレームと期限切れでプロセス停止・回収を行う（模擬CLI）',async t=>{
  for (const [method,ttl] of [['bad',5000],['never-answer',1300]]) {
    const rpc=open(t,ttl);
    let pid,descendant;
    try {
      await rpc.initialize();pid=await rpc.call('pid',{});descendant=await rpc.call('grandchild',{});
      await assert.rejects(rpc.call(method,{}),/invalid CLI frame|deadline/);
    } finally { await rpc.close(); }
    assert.throws(()=>process.kill(pid,0),e=>e.code==='ESRCH');
    try {
      process.kill(descendant,0);
      // Linux may retain an already terminated grandchild as a zombie until its new parent reaps it.
      assert.equal(process.platform,'linux');assert.match(readFileSync('/proc/'+descendant+'/stat','utf8'),/\) Z /);
    } catch(e) { if (e.code!=='ESRCH' && e.code!=='ENOENT') throw e; }
  }
});

test('封鎖と同じ受信バッファにある利用量は残し後続操作には応答しない',async t=>{
  const rpc=open(t,8000,undefined,()=>{throw Object.assign(new Error('breach'),{isolationBreach:true});});
  try {
    await rpc.initialize();
    await assert.rejects(rpc.call('batch',[
      {method:'item/completed',params:{item:{type:'agentMessage',text:'marker'}}},
      {method:'thread/tokenUsage/updated',params:{threadId:'child',tokenUsage:{total:{totalTokens:8}}}},
      {method:'turn/completed',params:{threadId:'child',turn:{id:'t',status:'completed'}}}
    ]),{isolationBreach:true});
    await assert.rejects(rpc.waitTurn('child','t'),{isolationBreach:true});
  } finally { await rpc.close(); }
  assert.equal(rpc.usage.get('child')?.totalTokens,8);
});
test('終了中の隔離逸脱と回収失敗を両方伝え、封鎖と利用量を維持する',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'harness-rpc-lab-'));
  t.after(()=>removeFixture(root));
  mkdirSync(path.join(root,'control'));
  const lab={root};
  let breach=false,restored=false;
  const client={usage:new Map(),async close(){
    breach=true;
    blockIsolation(lab);
    this.usage.set('child',{totalTokens:9});
    throw new Error('cleanup');
  }};
  await assert.rejects(finishNativeTurn(client,lab,()=>{restored=true;},()=>breach,['child']),e=>
    e.isolationBreach===true && e.cleanupUnconfirmed===true && e.usage[0].counts.totalTokens===9);
  assert.equal(restored,true);
  assert.equal(JSON.parse(readFileSync(path.join(root,'control/cleanup-unconfirmed.json'))).reason,'cleanup-unconfirmed');
  await assert.rejects(preflight(lab),{isolationBreach:true});
});

test('正常終了・期限切れ・回収失敗で最後に受信した累積利用量を一度だけ返す',async t=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'harness-rpc-lab-'));
  t.after(()=>removeFixture(root));
  mkdirSync(path.join(root,'control'));
  const lab={root};
  for (const mode of ['success','deadline','cleanup']) {
    const client={usage:new Map([['p',{totalTokens:1}]]),async close(){
      this.usage.set('p',{totalTokens:8});
      if(mode==='cleanup')throw new Error('close failed');
    }};
    const problem=mode==='deadline'?new Error('CLI deadline reached'):undefined;
    const expected=[{threadId:'p',counts:{totalTokens:8}},{threadId:'c',counts:null}];
    const result=finishNativeTurn(client,lab,()=>{},()=>false,['p','c'],problem);
    if(mode==='success')assert.deepEqual(await result,expected);
    else await assert.rejects(result,error=>{
      if(problem)assert.equal(error,problem);
      else assert.match(error.message,/cleanup unverified/);
      assert.deepEqual(error.usage,expected);
      return true;
    });
  }
});
