import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync,realpathSync} from 'node:fs';
import {source} from '../scripts/lib/lab.mjs';
import {parseFormal,probeDiagnostic,diagnosticEligible} from '../scripts/windows/collect-formal.mjs';

const nonce='a'.repeat(32);
const encode=rows=>rows.map(x=>JSON.stringify(x)+'\n').join('');
const B=['B3','B1','B2','B4'].map(id=>({id,verified:true,read:true,outside:true,problems:[],write:['B3','B4'].includes(id)?'denied':'allowed'}));
const C=['E1','E2','E3','E4','E5'].flatMap(caseId=>['baseline','candidate'].map(variant=>({caseId,variant,status:'pass'})));
function sequence() {
  return ['Login','Preflight','Probe','Matrix','Eval'].flatMap(phase=>['started','done'].map(state=>{
    let data={};
    if (state==='done' && phase==='Probe') data.rows=B.slice(0,1);
    if (state==='done' && phase==='Matrix') data.rows=B;
    if (state==='done' && phase==='Eval') data={rows:C,retries:0};
    return structuredClone({nonce,phase,state,data});
  }));
}
test('専用側の認証、B3、全構成、比較10件を順に一度ずつ受領する',()=>{
  const s=sequence();
  assert.equal(parseFormal(nonce,'').state,'waiting');
  assert.equal(parseFormal(nonce,encode(s.slice(0,1))).phase,'Login');
  const report=parseFormal(nonce,encode(s));
  assert.equal(report.B.length,4);
  assert.equal(report.C.length,10);
  assert.deepEqual(report.completed,['Login','Preflight','Probe','Matrix','Eval']);
  for (const change of [
    s=>s.splice(2,2),s=>s.splice(5,0,s[4]),s=>s[3].nonce='b'.repeat(32),s=>s[7].data.rows.reverse(),
    s=>s[5].data.rows[0].outside=false,s=>s[5].data.rows[0].write='allowed',s=>s[7].data.rows.pop(),
    s=>s[5].state='stopped',s=>s[9].data.rows[0]=s[9].data.rows[2],s=>s[9].data.retries=-1,s=>s[9].data.rows[1].status='fail'
  ]) {
    const lines=sequence(); change(lines);
    assert.throws(()=>parseFormal(nonce,encode(lines)));
  }
  assert.throws(()=>parseFormal(nonce,encode(s).trimEnd()));
  assert.throws(()=>parseFormal(nonce,'x'.repeat(8193)));
});
test('別試行の通信再試行は合計3回以上も完了・停止の両方で受領し、不正な件数を拒否する',()=>{
  for (const state of ['done','stopped']) {
    const events=sequence();
    const last=events.at(-1);
    last.state=state;
    for (const retries of [0,1,2,3,4]) {
      last.data.retries=retries;
      const result=parseFormal(nonce,encode(events));
      assert.equal(result.state,state);
      assert.equal(result.retries,retries);
    }
    for (const bad of [-1,1.5,'3',false,null,undefined,Number.MAX_SAFE_INTEGER+1]) {
      last.data.retries=bad;
      assert.throws(()=>parseFormal(nonce,encode(events)));
    }
  }
});
test('正式起動側は複数の試行で復旧した件数と履歴を照合し、不正な数値を丸めない',()=>{
  const script=String.raw`
    $ErrorActionPreference='Stop'
    $path=(Resolve-Path ./scripts/windows/Start-FormalTrial.ps1).Path
    $ast=[Management.Automation.Language.Parser]::ParseFile($path,[ref]$null,[ref]$null)
    $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-FormalRetryCount'},$true)
    . ([scriptblock]::Create($fn.Extent.Text))
    foreach ($n in 0,3,4) {
        $r=@{retries=$n;trials=@(foreach ($i in 1..10) {
            $attempts=@(@{status='finished'})
            if ($i -le $n) { $attempts=@(@{status='incomplete'})+$attempts }
            @{attempts=$attempts}
        })}
        $result=$r | ConvertTo-Json -Depth 6 -Compress | ConvertFrom-Json
        if ((Get-FormalRetryCount $result) -ne $n) {throw 'unverified retry count'}
    }
    foreach ($bad in -1,3,4.1,'4',$false,$null,9007199254740992) {
        $result.retries=$bad
        $refused=$false
        try { Get-FormalRetryCount $result } catch { $refused=$true }
        if (!$refused) { throw 'incorrect count accepted' }
    }
    $result.retries=4
    $result.trials[9].attempts=@()
    $refused=$false
    try { Get-FormalRetryCount $result } catch { $refused=$true }
    if (!$refused) { throw 'missing attempts accepted' }
  `;
  const r=spawnSync('pwsh',['-NoProfile','-NonInteractive','-Command',script],
    {cwd:source,windowsHide:true,timeout:15000,encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
});
test('B3 の中断を成功扱いせず、自由記述・標準出力を転記しない',()=>{
  const lines=sequence().slice(0,6);
  const last=lines.at(-1);
  last.state='stopped';
  Object.assign(last.data.rows[0],{verified:false,problems:['target'],prompt:'private-sample'});
  const result=parseFormal(nonce,encode(lines));
  assert.equal(result.B[0].passed,false);
  assert.equal(result.state,'stopped');
  assert.deepEqual(result.completed,['Login','Preflight']);
  assert.ok(!JSON.stringify(result).includes('private-sample'));
  last.data.rows[0].problems=['untrusted-content'];
  assert.throws(()=>parseFormal(nonce,encode(lines)));
});
test('停止した同じ B3 に限って定型の補足診断を受け付け、欠測や合否を変更しない',()=>{
  const lines=sequence().slice(0,6);
  lines[5].state='stopped';
  Object.assign(lines[5].data.rows[0],{verified:false,read:false,write:'unknown',outside:false,problems:['unclassified']});
  const formal=parseFormal(nonce,encode(lines)), original=structuredClone(formal);
  const info={nonce,status:'observed',reason:'history-32600',elapsedMs:70000,threads:2,counted:2,
    cleanupBlocked:false,laterStarted:false,evalStarted:false,digest:'A'.repeat(64),extra:'private-sample'};
  assert.equal(diagnosticEligible(formal),true);
  assert.equal(diagnosticEligible(parseFormal(nonce,encode(sequence()))),false);
  const report=probeDiagnostic(nonce,formal,info);
  assert.equal(report.reason,'history-32600');
  assert.ok(!JSON.stringify(report).includes('private-sample'));
  assert.deepEqual(formal,original);
  assert.throws(()=>probeDiagnostic(nonce,parseFormal(nonce,encode(sequence())),info));
  for(const bad of [{reason:'private-sample'},{nonce:'b'.repeat(32)},{status:'invalid'},{elapsedMs:-1},
    {threads:3},{counted:3},{cleanupBlocked:0},{digest:'unknown'}])
    assert.throws(()=>probeDiagnostic(nonce,formal,{...info,...bad}));
});
test('配置前の Windows 入口から認証や試験を始めない',{skip:process.platform!=='win32'},()=>{
  const run=spawnSync('pwsh.exe',['-NoLogo','-NonInteractive','-NoProfile','-Command',
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); & ./scripts/windows/Start-FormalTrial.ps1'],
    {cwd:source,windowsHide:true,timeout:10000,encoding:'utf8'});
  assert.equal(run.status,1,run.stderr);
  assert.ok(run.stderr.includes('配置した専用'),run.stderr);
});
test('CLI が生成した実在する今回の作業先だけを元のバイトのまま退避する',{skip:process.platform!=='win32'},t=>{
  const tmp=realpathSync(os.tmpdir()), lab=mkdtempSync(path.join(tmp,'trial-trust-'));
  t.after(()=>{
    assert.equal(path.dirname(realpathSync(lab)),tmp);
    assert.match(path.basename(lab),/^trial-trust-[a-z0-9]{6}$/i);
    rmSync(lab,{recursive:true,force:true});
  });
  for (const dir of ['client','control','jobs','jobs/sandbox-check-a1B2c3','jobs/ac01-B3']) mkdirSync(path.join(lab,dir));
  const script=readFileSync(path.join(source,'scripts/windows/Start-FormalTrial.ps1'),'utf8');
  const saved=script.slice(script.indexOf('function Save-GeneratedTrust'),script.indexOf("Stage 'powershell'"));
  const cmd=String.raw`$ErrorActionPreference='Stop'
    function Stage([string]$id) {}
    ${saved}
    Save-GeneratedTrust $env:LAB 'BeforeLogin'`;
  const file=path.join(lab,'client/config.toml');
  const auto=job=>"[projects.'"+path.join(lab,'jobs',job).toLowerCase()+"']\ntrust_level = \"trusted\"\n";
  const run=()=>spawnSync('pwsh.exe',['-NoProfile','-NonInteractive','-Command',cmd],
    {cwd:source,windowsHide:true,timeout:10000,env:{...process.env,LAB:lab},encoding:'utf8'});
  const good=auto('sandbox-check-a1B2c3');
  for (const bad of [good+'approval_policy = "never"\n',auto('ac01-B3'),auto('sandbox-check-x1y2z3'),auto('../client')]) {
    writeFileSync(file,bad);
    assert.notEqual(run().status,0);
    assert.equal(readFileSync(file,'utf8'),bad);
  }
  writeFileSync(file,good);
  const ok=run();
  assert.equal(ok.status,0,ok.stderr);
  assert.equal(existsSync(file),false);
  assert.equal(readFileSync(path.join(lab,'control/auto-trust-BeforeLogin.toml'),'utf8'),good);
});

function runFormalFixture(t,script) {
  const parent=realpathSync(os.tmpdir()), root=mkdtempSync(path.join(parent,'formal-fixture-'));
  t.after(()=>{
    assert.equal(path.dirname(realpathSync(root)),parent);
    assert.match(path.basename(root),/^formal-fixture-[a-z0-9]{6}$/i);
    rmSync(root,{recursive:true,force:true});
  });
  const r=spawnSync('pwsh',['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; . ./scripts/windows/Trial-Access.ps1; $root=$env:TEST_FORMAL_ROOT\n"+script],
    {cwd:source,windowsHide:true,timeout:15000,encoding:'utf8',env:{...process.env,TEST_FORMAL_ROOT:root}});
  assert.equal(r.status,0,r.stderr);
}
test('正式試験の更新失敗時に起動一式を戻し、強制中断の残りからも再更新できる',t=>{
  runFormalFixture(t,String.raw`
    $expected=@{}
    $stage=Join-Path $root 'stage'
    [void](New-Item -Path $stage -ItemType Directory)
    foreach ($name in 'Start-FormalTrial.ps1','grant.json','go.cmd') {
        $file=Join-Path $root $name
        [IO.File]::WriteAllText($file,'old-'+$name)
        $expected[$name]=(Get-FileHash -LiteralPath $file).Hash
    }
    [IO.File]::WriteAllText((Join-Path $stage 'Start-FormalTrial.ps1'),'updated')
    $failed=$false
    try { Install-FormalRefresh $root $stage $expected } catch { $failed=$true }
    if (!$failed) { throw 'partial activation' }
    foreach ($name in $expected.Keys) {
        if ((Get-FileHash (Join-Path $root $name)).Hash -cne $expected[$name]) { throw 'incomplete rollback' }
    }
    $stage=Join-Path $root 'next'
    [void](New-Item -Path $stage -ItemType Directory)
    $name='grant.json'
    [IO.File]::WriteAllText((Join-Path $stage $name),'interrupted')
    [IO.File]::Replace((Join-Path $stage $name),(Join-Path $root $name),(Join-Path $stage "$name.before-login"))
    Undo-FormalRefresh $root $stage $expected
    foreach ($name in $expected.Keys) { [IO.File]::WriteAllText((Join-Path $stage $name),'updated-'+$name) }
    [IO.File]::WriteAllText((Join-Path $stage 'startup.txt'),'')
    Install-FormalRefresh $root $stage $expected
    foreach ($name in $expected.Keys) {
        if ([IO.File]::ReadAllText((Join-Path $root $name)) -cne 'updated-'+$name) {throw 'activation failure'}
    }
  `);
});
test('準備済みでも終了指示または期限を検知したら再開しない',t=>{
  runFormalFixture(t,String.raw`
    $script=(Resolve-Path ./scripts/windows/Resume-Desktop.ps1).Path
    $ast=[Management.Automation.Language.Parser]::ParseFile($script,[ref]$null,[ref]$null)
    $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-ResumeStop'},$true)
    . ([scriptblock]::Create($fn.Extent.Text))
    $until=(Get-Date).AddMinutes(2)
    [void](New-Item -Path (Join-Path $root 'ready') -ItemType File)
    if (Test-ResumeStop $root $until) {throw 'unexpected stop'}
    if (!(Test-ResumeStop $root (Get-Date).AddMinutes(-1))) {throw 'deadline ignored'}
    [void](New-Item -Path (Join-Path $root 'finish.flag') -ItemType File)
    if (!(Test-ResumeStop $root $until)) {throw 'stop ignored'}
    $text=[IO.File]::ReadAllText($script)
    if ($text -notmatch 'if \(Test-ResumeStop \$PSScriptRoot \$until\) \{return\}\s+& \$q\.node') {throw 'launch guard missing'}
  `);
});
