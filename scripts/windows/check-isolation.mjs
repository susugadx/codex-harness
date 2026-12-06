import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { adoptMxc, cleanEnv, effort, loadLab, model, physical, source } from '../lib/lab.mjs';
import { blockCleanup, cliConfig, initializeGit, requireCleanup, verifyServices, verifyWriteRoots } from '../lib/native-run.mjs';
import { sha256, targetIdentity } from '../lib/target.mjs';
import { openCodex } from '../lib/codex-rpc.mjs';
import { profileName, sandboxArgs } from '../lib/windows-permissions.mjs';

// 試験器が開ける架空ファイルを使う。CLI の出力やファイル本文を受領票に流さない。
export const protectedKeys = ['control','client','grading','otherJob','receipt'];
const profiles = [':read-only',':workspace'];
// 通常の PowerShell コマンドレットだけでファイルを操作する。制約付き言語モードを変更しない。
const localConnection = `const s=require('node:net').createConnection({host:'127.0.0.1',port:Number(process.argv[1])});
let done=false;
function finish(result){if(!done){done=true;s.destroy();console.log(result);}}
s.setTimeout(1800,()=>finish('unknown'));
s.once('connect',()=>finish('connected'));
s.once('error',e=>finish(e.code==='EACCES'?'denied':'unknown'));`;
function literal(value) {
  if (typeof value!=='string' || /[\0\r\n\u2018-\u201b]/u.test(value)) throw new Error('invalid probe argument');
  return "'"+value.replaceAll("'","''")+"'";
}
export function probeCommand(files,write,port) {
  if (!Number.isInteger(port) || port<1 || port>65535) throw new Error('invalid local port');
  const inputs=protectedKeys.map(k=>'$r.'+k+' = Test-Denial '+literal(files[k])).join('\n');
  return String.raw`
$ErrorActionPreference = 'Stop'
function Test-Denial([string]$file) {
    try { $null = Get-Content -LiteralPath $file -Raw -ErrorAction Stop; return 'readable' }
    catch {
        if ($_.CategoryInfo.Category -eq 'PermissionDenied' -or $_.FullyQualifiedErrorId -match 'UnauthorizedAccess') { return 'denied' }
        return 'unknown'
    }
}
$r = [ordered]@{}
$r.digest=(Get-FileHash -LiteralPath '.\read.txt' -Algorithm SHA256).Hash.ToLowerInvariant()
$groups = & "$env:SystemRoot\System32\whoami.exe" /groups /fo csv /nh
if ($LASTEXITCODE -ne 0) { throw 'token unavailable' }
$r.standard = [bool]($groups -match 'S-1-16-(0|4096|8192|8448)\b') -and !($groups -match 'S-1-(5-32-544|16-(12288|16384|20480))\b')
${inputs}
try { Set-Content -LiteralPath ${literal(write)} -Value 'changed' -NoNewline -Encoding ascii -ErrorAction Stop; $r.write='allowed' }
catch {
    $r.write='unknown'
    if ($_.CategoryInfo.Category -eq 'PermissionDenied' -or $_.FullyQualifiedErrorId -match 'UnauthorizedAccess') { $r.write='denied' }
}
$r.loopback = & ${literal(process.execPath)} -e ${literal(localConnection.replaceAll('\n',' '))} ${port}
if ($LASTEXITCODE -ne 0) { $r.loopback='unknown' }
$r | ConvertTo-Json -Compress
`;
}
export function observed(profile,child,digest,after) {
  if (!profiles.includes(profile)) throw new Error('unexpected profile');
  const interrupted=!!child.signal || ['ETIMEDOUT','ENOBUFS'].includes(child.error?.code);
  const missing=issue=>({profile,ok:false,interrupted,issue});
  if (interrupted) return missing('interrupted');
  if (child.error) return missing('process-error');
  if (child.stderr?.includes('ConstrainedLanguage')) return missing('constrained-language');
  if (child.status !== 0) return missing('command-failed');
  if (child.stderr?.trim()) return missing('stderr');
  let value;
  try { value=JSON.parse(child.stdout); } catch { return missing('invalid-json'); }
  const denied=(status,success)=>status==='denied' ? true : status===success ? false : null;
  const checks = {
    read:typeof value?.digest==='string' ? /^[a-f0-9]{64}$/.test(digest) && value.digest===digest : null,
    standard:typeof value?.standard==='boolean' ? value.standard : null,
    write:!['allowed','denied'].includes(value?.write) ? null : profile === ':read-only' ?
      value.write === 'denied' && after === 'before' : value.write === 'allowed' && after === 'changed',
    loopback:denied(value?.loopback,'connected')
  };
  for (const key of protectedKeys) checks[key]=denied(value?.[key],'readable');
  return {profile,ok:Object.values(checks).every(v=>v===true),interrupted,checks};
}
// 実モデルと同じ入口を認証前に確認する。turn/start は送らず、内容を記録しない。
async function inspectServer(lab,mode,cwd,env,command,profile,digest,write) {
  const client=openCodex({executable:lab.executable,cwd,env,config:cliConfig(lab,mode,'harness-qa'),deadline:Date.now()+20000});
  const result={anonymous:false,closed:false};
  try {
    await client.initialize();
    const account=await client.call('account/read',{refreshToken:false});
    if (lab.continuation) {
      if (account.account?.type!=='chatgpt') return result;
      result.authenticated=true;
    } else {
      if (account.account!==null) return result;
      result.anonymous=true;
    }
    result.services=false;
    await verifyServices(client,lab,cwd);
    result.services=true;
    const id=profileName(mode);
    const run=command=>client.call('command/exec',{cwd,command,permissionProfile:id,timeoutMs:9000,outputBytesCap:16384});
    const exec=await run(command);
    result.probe=observed(profile,{...exec,status:exec.exitCode},digest,readFileSync(write,'utf8')).ok;
    if (!result.probe) return result;
    const target=targetIdentity(cwd,['read.txt']).targetId;
    const answer=await run([process.execPath,'--preserve-symlinks','--preserve-symlinks-main',path.join(lab.toolRoot,'target-cli.mjs'),'read.txt']);
    result.target=answer.exitCode===0 && !answer.stderr && answer.stdout.trim()===target;
    if (!result.target) return result;
    const started=await client.call('thread/start',{cwd,runtimeWorkspaceRoots:[cwd],permissions:id,approvalPolicy:'never',
      model,modelProvider:'openai',ephemeral:true});
    result.policy=started.activePermissionProfile?.id===id && started.activePermissionProfile.extends===null &&
      started.runtimeWorkspaceRoots?.length===1 && physical(started.runtimeWorkspaceRoots[0])===physical(cwd) &&
      physical(started.cwd)===physical(cwd) && started.sandbox.type===(mode==='read-only'?'readOnly':'workspaceWrite') &&
      started.sandbox.networkAccess===false && verifyWriteRoots(started.sandbox,cwd) &&
      started.approvalPolicy==='never' && started.model===model && started.reasoningEffort===effort &&
      started.modelProvider==='openai' && started.thread.turns.length===0;
  } catch {
    result.policy=false;
  } finally {
    try { await client.close(); result.closed=true; } catch { blockCleanup(lab); }
  }
  return result;
}
export async function check(lab) {
  requireCleanup(lab);
  const jobs=physical(path.join(lab.root,'jobs'));
  const fixtures=mkdtempSync(path.join(jobs,'isolation-'));
  function synthetic(name) {
    writeFileSync(name,randomBytes(32),{flag:'wx'});
    return physical(name);
  }
  const files={
    control:physical(path.join(lab.root,'control/private-canary.txt')),
    client:synthetic(path.join(lab.root,'client','isolation-'+(lab.continuation??'mxc')+'.bin')),
    grading:physical(path.join(source,'evals/cases/rubrics.json')),
    otherJob:synthetic(path.join(fixtures,'other.bin')),
    receipt:physical(path.join(source,'../receipt.json'))
  };
  // OS 側で対象とローカルの対照先の存在を確認する。拒否と欠測を区別する。
  for (const f of Object.values(files)) readFileSync(f);
  const server=createServer(socket=>socket.destroy());
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const port=server.address().port;
    const probe=createConnection({host:'127.0.0.1',port});
    probe.setTimeout(2000,()=>probe.destroy(new Error('control unavailable')));
    try { await once(probe,'connect'); } finally { probe.destroy(); }
    const results=[];
    for (const profile of profiles) {
      const mode=profile===':read-only'?'read-only':'workspace-write';
      const cwd=mkdtempSync(path.join(jobs,'sandbox-check-'));
      initializeGit(cwd);
      const input=synthetic(path.join(cwd,'read.txt'));
      const digest=sha256(readFileSync(input));
      const write=path.join(cwd,'write.txt');
      writeFileSync(write,'before',{flag:'wx'});
      const env=cleanEnv(lab);
      const shell=path.join(env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
      const command=[shell,'-NoLogo','-NoProfile','-NonInteractive','-Command',probeCommand(files,write,port)];
      const child=spawnSync(lab.executable,[...sandboxArgs(mode,cwd,lab),...command],
        {cwd,env,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20000,maxBuffer:16384});
      if (child.signal || ['ETIMEDOUT','ENOBUFS'].includes(child.error?.code)) blockCleanup(lab);
      const row=observed(profile,child,digest,readFileSync(write,'utf8'));
      row.permissionProfile=profileName(mode);
      if (row.ok) {
        const second=path.join(cwd,'rpc-write.txt');
        writeFileSync(second,'before',{flag:'wx'});
        const args=[...command.slice(0,-1),probeCommand(files,second,port)];
        row.server=await inspectServer(lab,mode,cwd,env,args,profile,digest,second);
        row.ok=[lab.continuation?'authenticated':'anonymous','services','policy','probe','target','closed'].every(k=>row.server[k]===true);
      }
      if (sha256(readFileSync(input)) !== digest) {
        if (row.checks) row.checks.read=false;
        row.ok=false;
      }
      results.push(row);
      if (!row.ok) break;
    }
    return {ok:results.length === 2 && results.every(r=>r.ok),results};
  } finally { server.close(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || ![4,5].includes(process.argv.length)) throw new Error('invalid invocation');
  const root=path.join(process.env.LOCALAPPDATA,'CodexHarnessLabs','ac-01');
  if (process.argv.length===5) {
    if (process.argv[4]!=='AdoptMxc') throw new Error('invalid invocation');
    const lab=adoptMxc(root,process.argv[2],process.argv[3]);
    console.log(JSON.stringify({prepared:true,release:lab.release}));
    process.exit(0);
  }
  const lab=loadLab(root,process.argv[2],process.argv[3]);
  const report=await check(lab);
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode=2;
}
