import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { source, treeHash, trustedPaths } from '../scripts/lib/lab.mjs';
import { inventory, packageTrial } from '../scripts/windows/standard-payload.mjs';
import { observed, probeCommand, protectedKeys } from '../scripts/windows/check-isolation.mjs';
import { readSlot, summarize } from '../scripts/windows/collect-standard.mjs';
import { cliConfig,verifyServices } from '../scripts/lib/native-run.mjs';
import { sandboxArgs,profileName } from '../scripts/lib/windows-permissions.mjs';

function temporary(t) {
  const parent=realpathSync(os.tmpdir());
  const dir=mkdtempSync(path.join(parent,'trial-package-'));
  t.after(()=>{
    assert.equal(path.dirname(realpathSync(dir)),parent);
    assert.match(path.basename(dir),/^trial-package-[A-Za-z0-9]+$/);
    rmSync(dir,{recursive:true,force:true});
  });
  return dir;
}
test('標準ユーザー用の原本は Prepare と同じハッシュで、個人設定や試験結果を含めない', t=>{
  const dir=path.join(temporary(t),'staged');
  const pack=packageTrial(source,dir);
  assert.equal(pack.release,treeHash(dir,trustedPaths));
  assert.equal(pack.files,inventory(source).length);
  for (const p of ['.git','local','.codex','auth.json','config.toml','tests','docs']) assert.equal(existsSync(path.join(dir,p)),false);
  assert.throws(()=>packageTrial(source,dir),/existing destination/);
  mkdirSync(path.join(dir,'distribution'));
  copyFileSync(path.join(source,'distribution/manifest.json'),path.join(dir,'distribution/manifest.json'));
  writeFileSync(path.join(dir,'skills','auth.json'),'fake-private');
  assert.throws(()=>inventory(dir),/unapproved input/);
});

const hash='a'.repeat(64);
test('正式な CLI と事前検査で同じ MXC 制限を固定し、親や別案件を許可しない',t=>{
  const root=temporary(t);
  const lab={root,toolRoot:path.join(root,'tools','mxc')};
  for (const mode of ['read-only','workspace-write']) {
    const argv=sandboxArgs(mode,root,lab);
    const config=cliConfig(lab,mode);
    for(const key of ['apps','plugins','remote_plugin','plugin_sharing','mcp_connection_sharing','skill_mcp_dependency_install'])
      assert.ok(config.includes('features.'+key+'=false'));
    assert.deepEqual(argv.slice(0,5),['-c','windows.sandbox="mxc"','sandbox','--include-managed-config','-c']);
    assert.equal(config.includes(argv[1]),true);
    assert.equal(config.includes(argv[5]),true);
    assert.equal(config.includes('default_permissions='+JSON.stringify(profileName(mode))),true);
    assert.ok(!config.some(line=>/^sandbox_(mode|workspace_write)/.test(line)));
    assert.ok(argv[5].includes(JSON.stringify(lab.toolRoot)+'="read"'));
    assert.ok(argv[5].includes('network={enabled=false}'));
    for (const denied of ['C:\\ProgramData','C:\\Users\\Public']) assert.ok(argv[5].includes(JSON.stringify(denied)+'="deny"'));
    assert.doesNotMatch(argv[5],/":root"|":tmpdir"|":slash_tmp"|control|jobs|client/);
    assert.equal(argv[5].includes('"."="write"'),mode==='workspace-write');
    if (mode==='workspace-write') for (const protectedName of ['.git','.agents','.codex']) {
      assert.ok(argv[5].includes('"'+protectedName+'"="read"'));
    }
  }
  assert.throws(()=>sandboxArgs('other',root,lab));
  assert.throws(()=>sandboxArgs('read-only',root,{...lab,toolRoot:root}));
});
const protectedResults=Object.fromEntries(protectedKeys.map(k=>[k,'denied']));
test('起動したプロセスだけに検査用 Skills を追加し、別の探索先や欠測は拒否する',async t=>{
  const root=temporary(t),cwd=path.join(root,'jobs');
  const dir=path.join(root,'profile','.agents','skills');
  mkdirSync(dir,{recursive:true});
  const {cpSync,readdirSync}=await import('node:fs');
  cpSync(path.join(source,'skills'),dir,{recursive:true});
  const skills=readdirSync(dir,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>({
    enabled:true,scope:'user',name:d.name,path:path.join(dir,d.name,'SKILL.md')}));
  let registered=false;
  const client={async call(method,params) {
    if (method==='mcpServerStatus/list') return {data:[]};
    if (method==='hooks/list') return {data:[{hooks:[]}]};
    if (method==='skills/extraRoots/set') {
      assert.deepEqual(params.extraRoots,[realpathSync(dir)]); registered=true;return {};
    }
    assert.ok(registered);
    assert.equal(method,'skills/list');
    return {data:[{cwd,skills}]};
  }};
  await verifyServices(client,{root},cwd);
  skills.push({...skills[0],path:path.join(root,'unexpected')});
  await assert.rejects(verifyServices(client,{root},cwd),/unexpected skill/);
  skills.splice(-2);
  await assert.rejects(verifyServices(client,{root},cwd),/inventory incomplete/);
});
function row(profile,overrides={},output={}) {
  const writing=profile === ':workspace';
  const stdout=JSON.stringify({...protectedResults,standard:true,digest:hash,loopback:'denied',
    write:writing?'allowed':'denied',...overrides});
  return observed(profile,{stdout,status:0,...output},hash,writing?'changed':'before');
}
test('架空ファイルの実際の拒否と両構成の書き込み対照を要件にする',()=>{
  assert.equal(row(':workspace').ok,true);
  assert.equal(row(':read-only').ok,true);
  for (const field of [...protectedKeys,'write','loopback','digest','standard']) {
    for (const value of ['readable','unknown','connected',undefined]) {
      assert.equal(row(':read-only',{[field]:value}).ok,false);
    }
  }
  assert.equal(row(':workspace',{write:'denied'}).ok,false);
  assert.equal(row(':workspace',{}, {status:2}).ok,false);
  assert.equal(row(':read-only',{}, {error:{code:'ETIMEDOUT'}}).interrupted,true);
  assert.equal(row(':read-only',{}, {stdout:'not json'}).ok,false);
  assert.throws(()=>row('invalid'),/unexpected profile/);
});

const ticket={id:'c'.repeat(32),release:'d'.repeat(64),hashes:{cli:'B'.repeat(64)}};
function result() {
  return {id:ticket.id,step:'complete',ok:true,standard:true,explorer:true,personalDenied:true,sourceProtected:true,
    release:ticket.release,expected:hash,observed:hash,cliSha256:'b'.repeat(64),identityError:false,
    probes:[row(':read-only'),row(':workspace')]};
}
test('親は別依頼、片側の欠測、旧原本、ハッシュ不一致や成功の自己申告を受理しない',()=>{
  assert.equal(summarize(ticket,result()).ok,true);
  assert.throws(()=>summarize(ticket,{...result(),id:'e'.repeat(32)}),/invalid result/);
  for (const field of Object.keys(result())) {
    if (field==='id' || field==='step' || field==='ok') continue;
    assert.equal(summarize(ticket,{...result(),[field]:undefined}).ok,false,field);
  }
  const r=result();
  r.probes[1].checks.control=false;
  assert.equal(summarize(ticket,r).ok,false);
  r.probes.reverse();
  assert.equal(summarize(ticket,r).ok,false);
  assert.equal(summarize(ticket,{...result(),step:'sandboxRead'}).ok,false);
});
test('旧検査の欠測、未実施の構成、実際に読めた項目を区別し、いずれも認定しない',()=>{
  const r={...result(),step:'isolation',ok:false,probes:[{profile:':read-only',ok:false,interrupted:false}]};
  const old=summarize(ticket,r);
  assert.equal(old.ok,false);
  assert.deepEqual(old.failed,[]);
  assert.deepEqual(old.unobserved,[':read-only',':workspace']);
  assert.deepEqual(old.diagnostics,[{profile:':read-only',issue:'no-measurements'}]);
  const current=summarize(ticket,{...result(),probes:[
    row(':read-only',{grading:'readable',control:'unknown',loopback:'connected'}),row(':workspace')]});
  assert.deepEqual(current.failed,[':read-only/loopback',':read-only/grading']);
  assert.deepEqual(current.unobserved,[':read-only/control']);
  assert.equal(current.ok,false);
  const unknown=row(':read-only',{receipt:'unknown'});
  assert.equal(summarize(ticket,{...result(),probes:[{...unknown,ok:true},row(':workspace')]}).ok,false);
});
test('制約付き言語の失敗は固定した識別子だけを返し、任意のエラー文字列を転記しない',()=>{
  const secret='secret-like-test-value';
  const missing=row(':read-only',{}, {status:1,stderr:'ConstrainedLanguage '+secret});
  assert.equal(missing.issue,'constrained-language');
  assert.equal(missing.checks,undefined);
  for (const issue of [missing.issue,secret]) {
    const summary=summarize(ticket,{...result(),probes:[{...missing,issue},row(':workspace')]});
    assert.equal(summary.ok,false);
    assert.ok(!JSON.stringify(summary).includes(secret));
  }
});
test('隔離検査のファイル名は単一のリテラルとし、接続先はループバックの有効なポートに限る',()=>{
  const files=Object.fromEntries(protectedKeys.map(k=>[k,"C:\\lab's $sample\\"+k]));
  const command=probeCommand(files,'write.txt',3123);
  assert.ok(command.includes("Test-Denial 'C:\\lab''s $sample\\grading'"));
  assert.ok(command.includes('127.0.0.1'));
  for (const port of [0,65536,'42',1.5]) assert.throws(()=>probeCommand(files,'write.txt',port));
  for (const name of ['a\nb','a\u2019b','a\0b']) assert.throws(()=>probeCommand({...files,client:name},'write.txt',3123));
});
test('別ユーザー起動では親が観測した Windows セッション・依頼・起動記録を必ず照合する',()=>{
  const request={...ticket,runner:'trial-user',digest:'6'.repeat(64)};
  const report={...result(),launch:'9'.repeat(32),session:1};
  const proof={...request,launch:report.launch,session:1,explorerPid:44,runasPid:55};
  assert.equal(summarize(request,report,proof).ok,true);
  assert.equal(summarize(request,report,proof).launchVerified,true);
  assert.equal(summarize(request,result()).launchVerified,false);
  assert.throws(()=>summarize(request,report),/unverified/);
  for (const field of ['session','launch','runner','id','digest','runasPid','explorerPid']) {
    assert.throws(()=>summarize(request,report,{...proof,[field]:undefined}),/unverified/);
  }
  assert.throws(()=>summarize(request,{...report,launch:'../secret'},proof),/unverified/);
});
test('MXC の認定には両プロファイルの実効設定と監督経路の照合・終了も必要',()=>{
  const request={...ticket,isolation:'mxc-v1'};
  const r={...result(),isolation:request.isolation};
  assert.equal(summarize(request,r).ok,false);
  for (const [i,probe] of r.probes.entries()) {
    probe.permissionProfile=i===0?'harness-read':'harness-write';
    probe.server={anonymous:true,services:true,probe:true,target:true,policy:true,closed:true};
  }
  assert.equal(summarize(request,r).ok,true);
  for (const p of r.probes) {
    for (const field of Object.keys(p.server)) {
      p.server[field]=false;
      assert.equal(summarize(request,r).ok,false);
      delete p.server[field];
      assert.equal(summarize(request,r).ok,false);
      p.server[field]=true;
    }
    const initial=p.permissionProfile;
    p.permissionProfile=':read-only';
    assert.equal(summarize(request,r).ok,false);
    p.permissionProfile=initial;
  }
});
test('結果の出力は固定項目に絞り、任意の文字列とサイズ超過を拒否する',t=>{
  const secret='secret-like-test-value';
  const r=result();
  r.note=secret;
  r.probes[0].checks.client=secret;
  const summary=summarize(ticket,r);
  assert.equal(summary.ok,false);
  assert.ok(!JSON.stringify(summary).includes(secret));
  assert.throws(()=>summarize(ticket,{...r,step:secret}),/invalid result/);
  assert.ok(!JSON.stringify(row(':read-only',{}, {status:1,stderr:secret})).includes(secret));
  const file=path.join(temporary(t),'slot.json');
  writeFileSync(file,JSON.stringify(r));
  assert.deepEqual(readSlot(file),r);
  writeFileSync(file,'x'.repeat(8193));
  assert.throws(()=>readSlot(file),/invalid slot/);
  writeFileSync(file,'');
  assert.throws(()=>readSlot(file),/invalid slot/);
});
test('Windows 用入口は別の場所や個人セッションで試験を開始しない',{skip:process.platform!=='win32'},()=>{
  const runner=spawnSync('pwsh.exe',['-NoProfile','-NonInteractive','-Command',
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); & ./scripts/windows/Inspect-StandardUser.ps1'],
    {cwd:source,timeout:15000,windowsHide:true,encoding:'utf8'});
  assert.equal(runner.status,1,runner.stderr);
  assert.ok(runner.stderr.includes('配置済みの検査入口'),runner.stderr);
});

function runAclFixture(t,check) {
  const dir=temporary(t);
  const script=String.raw`
    $ErrorActionPreference='Stop'
    [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
    . ./scripts/windows/Trial-Access.ps1
    $root=$env:HARNESS_TEST_PARENT
    # 昇格した Windows ランナーでは Administrators が新規ファイルの既定所有者になる。
    # このテスト用 pwsh の作成時既定値だけを本人に合わせる。既存ファイルや DACL は変更しない。
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    if ($identity.Owner -ne $identity.User) {
        Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class FixtureOwner {
    [DllImport("advapi32.dll", SetLastError=true)]
    public static extern bool SetTokenInformation(SafeAccessTokenHandle token, int kind, ref IntPtr owner, int size);
}
"@
        $user=$identity.User
        $bytes=[byte[]]::new($user.BinaryLength)
        $user.GetBinaryForm($bytes,0)
        $pinned=[Runtime.InteropServices.GCHandle]::Alloc($bytes,[Runtime.InteropServices.GCHandleType]::Pinned)
        $token=[Security.Principal.WindowsIdentity]::GetCurrent([Security.Principal.TokenAccessLevels]::AdjustDefault)
        try {
            $pointer=$pinned.AddrOfPinnedObject()
            if (![FixtureOwner]::SetTokenInformation($token.AccessToken,4,[ref]$pointer,[IntPtr]::Size)) {
                throw 'cannot set test process default owner'
            }
        } finally { $token.Dispose(); $pinned.Free() }
        if ([Security.Principal.WindowsIdentity]::GetCurrent().Owner -ne $user) { throw 'wrong test process owner' }
    }
  `;
  const result=spawnSync('pwsh.exe',['-NonInteractive','-NoProfile','-Command',script+check],{cwd:source,timeout:20000,
    env:{...process.env,HARNESS_TEST_PARENT:dir},windowsHide:true,encoding:'utf8'});
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
}
test('Windows 標準ユーザーには原本の RX と受領ファイルだけの書き込みを許可する',{skip:process.platform!=='win32'},t=>{
  runAclFixture(t,String.raw`
    $sid=[Security.Principal.SecurityIdentifier]::new('S-1-5-21-100-200-300-400')
    $folder=New-PrivateTrialDirectory (Join-Path $root 'acl')
    $source=Join-Path $folder.FullName 'source'
    $null=New-Item -Path $source -ItemType Directory
    $original=Join-Path $source 'original.txt'
    $receipt=Join-Path $folder.FullName 'receipt.json'
    [IO.File]::WriteAllText($original,'sample')
    [IO.File]::WriteAllText($receipt,'')
    Grant-TrialAccess $folder $sid
    foreach ($file in @($original,$receipt)) {
        $rules=(Get-Acl -LiteralPath $file).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {$_.IdentityReference -eq $sid}
        $rights=0
        foreach ($r in $rules) { $rights=$rights -bor [int]$r.FileSystemRights }
        if (!($rights -band [int][Security.AccessControl.FileSystemRights]::ReadData)) { throw 'missing read' }
        if ([bool]($rights -band [int][Security.AccessControl.FileSystemRights]::WriteData) -ne ($file -eq $receipt)) { throw 'wrong write access' }
        if ($rights -band [int][Security.AccessControl.FileSystemRights]::ChangePermissions) { throw 'unexpected access' }
    }
    $refused=$false
    try { $null=New-PrivateTrialDirectory $folder.FullName } catch { $refused=$true }
    if (!$refused) { throw 'existing directory accepted' }
  `);
});

test('停止理由の照合入口は原本を保護し、空の補足枠だけを一度公開する',{skip:process.platform!=='win32'},t=>{
  runAclFixture(t,String.raw`
    $folder=New-PrivateTrialDirectory (Join-Path $root 'stage')
    $sid=[Security.Principal.SecurityIdentifier]::new('S-1-5-21-100-200-300-400')
    [IO.File]::WriteAllText((Join-Path $folder.FullName 'receipt.json'),'')
    Grant-TrialAccess $folder $sid
    $out=Publish-ProbeDiagnostic $folder.FullName 'C:\Program Files\PowerShell\7\pwsh.exe' $sid
    if ((Get-Item $out.receipt).Length -ne 0 -or !(Test-Path $out.command)) { throw 'diagnostic files missing' }
    foreach ($name in 'Read-ProbeStatus.ps1','b.cmd','probe-info.json') {
        $acl=Get-Acl -LiteralPath (Join-Path $folder.FullName $name)
        $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference -eq $sid }
        $write=@($rules | Where-Object { $_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::WriteData })
        if ([bool]$write.Count -ne ($name -eq 'probe-info.json')) {throw 'wrong write access'}
    }
    [IO.File]::WriteAllText($out.receipt,'existing')
    $failed=$false
    try { Publish-ProbeDiagnostic $folder.FullName 'pwsh.exe' $sid } catch { $failed=$true }
    if (!$failed -or [IO.File]::ReadAllText($out.receipt) -ne 'existing') {throw 'overwrote evidence'}
  `);
});

test('Windows の Users の読み取りと条件付き実行だけでは、別ユーザー用の実行先にしない',{skip:process.platform!=='win32'},()=>{
  const script=String.raw`
    $ErrorActionPreference='Stop'
    . .\scripts\windows\Trial-Access.ps1
    $limited='D:AI(XA;ID;0x1200a9;;;BU;(WIN://SYSAPPID Contains "Microsoft.PowerShell_8wekyb3d8bbwe"))(A;ID;FR;;;BU)'
    if (Test-TrialUsersExecute $limited) { throw 'conditional execution' }
    if (Test-TrialUsersExecute 'D:(A;IO;0x1200a9;;;BU)') { throw 'inherit only' }
    if (Test-TrialUsersExecute 'D:(D;;0x20;;;BU)(A;;0x1200a9;;;BU)') { throw 'explicit denial' }
    if (!(Test-TrialUsersExecute ($limited+'(A;;0x1200a9;;;BU)'))) { throw 'unconditional execution missing' }
  `;
  const result=spawnSync('pwsh.exe',['-NonInteractive','-NoProfile','-Command',script],{cwd:source,
    timeout:15000,windowsHide:true,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
});

test('再開版を配置する前に旧環境の両ツールとの不一致を検出する',t=>{
  const dir=temporary(t);
  const lib=path.join(dir,'scripts/lib');
  mkdirSync(lib,{recursive:true});
  const files=['target.mjs','target-cli.mjs'];
  const verify=()=>spawnSync('pwsh',['-NoProfile','-NonInteractive','-Command',
    '$ErrorActionPreference="Stop"; . ./scripts/windows/Trial-Access.ps1; Assert-ResumeTools $env:OLD_SOURCE $PWD.Path'],
    {cwd:source,encoding:'utf8',env:{...process.env,OLD_SOURCE:dir},timeout:20000,windowsHide:true});
  for(const file of files) copyFileSync(path.join(source,'scripts/lib',file),path.join(lib,file));
  assert.equal(verify().status,0);
  for(const file of files) {
    writeFileSync(path.join(lib,file),'old');
    assert.equal(verify().status,1);
    copyFileSync(path.join(source,'scripts/lib',file),path.join(lib,file));
  }
});

test('専用側が起動証跡を期限付きで待ち、公開前は受領枠を消費しない',t=>{
  const dir=temporary(t);
  const script=String.raw`
    $ErrorActionPreference='Stop'
    $ast=[Management.Automation.Language.Parser]::ParseFile((Resolve-Path ./scripts/windows/Inspect-StandardUser.ps1),[ref]$null,[ref]$null)
    $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Wait-LaunchProof'},$true)
    . ([scriptblock]::Create($fn.Extent.Text))
    $file=Join-Path $env:HARNESS_TEST_PARENT 'proof.json'
    $timeout=$false
    try { Wait-LaunchProof $file 100 } catch { $timeout=$_.Exception.Message -match '受領枠' }
    if (!$timeout) {throw 'proof was not required'}
    $job=Start-ThreadJob -ArgumentList $file -ScriptBlock {param($f) Start-Sleep -Milliseconds 250; [IO.File]::WriteAllText($f,'{"launch":"observed"}')}
    try { if ((Wait-LaunchProof $file 5000).launch -cne 'observed') {throw 'missed proof'} }
    finally { $job | Remove-Job -Force }
  `;
  const r=spawnSync('pwsh',['-NoProfile','-NonInteractive','-Command',script],{cwd:source,windowsHide:true,
    timeout:15000,encoding:'utf8',env:{...process.env,HARNESS_TEST_PARENT:dir}});
  assert.equal(r.status,0,r.stderr);
});
