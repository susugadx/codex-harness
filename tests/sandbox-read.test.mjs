import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { blockCleanup, requireCleanup } from '../scripts/lib/native-run.mjs';
import { prepareLab, source } from '../scripts/lib/lab.mjs';
import { sandboxRead } from '../scripts/lib/sandbox-read.mjs';
import { sha256 } from '../scripts/lib/target.mjs';

function temporary(t) {
  const parent = mkdtempSync(path.join(os.tmpdir(),'harness-read-contract-'));
  t.after(() => rmSync(parent,{recursive:true,force:true}));
  return parent;
}
function options(t,command) {
  const parentDirectory = temporary(t);
  return {parentDirectory,environment:() => ({SystemRoot:parentDirectory}),execute:(exe,args,opts) => {
    if (args[0] === '--version') return {status:0,stdout:'codex-cli 1.0.0'};
    assert.deepEqual(args.slice(0,5),['-c','windows.sandbox="mxc"','sandbox','--include-managed-config','-c']);
    assert.match(args[5],/^permissions\.harness-read=.*":minimal"="read".*network=\{enabled=false\}/);
    assert.deepEqual(args.slice(6,11),['-P','harness-read','-C',opts.cwd,'--']);
    assert.deepEqual(args.slice(12,16),['-NoLogo','-NoProfile','-NonInteractive','-Command']);
    assert.match(args.at(-1),/Get-FileHash .*'\.\/read\.txt'/);
    assert.equal(args.some(arg=>/[0-9a-f]{64}/i.test(arg)),false);
    return command(opts.cwd);
  }};
}

test('SandboxRead は模擬CLIの出力を毎回新しい架空入力のハッシュと照合する', t => {
  const config = options(t,cwd => ({status:0,stdout:sha256(readFileSync(path.join(cwd,'read.txt'))).toUpperCase()}));
  const first = sandboxRead(process.execPath,config), second = sandboxRead(process.execPath,config);
  assert.equal(first.ok,true);
  assert.equal(first.observedSha256,first.expectedSha256);
  assert.equal(second.ok,true);
  assert.notEqual(first.expectedSha256,second.expectedSha256);
  assert.deepEqual(readdirSync(config.parentDirectory),[]);
});

test('SandboxRead はゼロ終了の欠測・誤値、非ゼロ終了、期限切れを成功に数えない', t => {
  const identity = 'windows sandbox failed: registered Core process has no package identity';
  for (const [child,expected,uncertain] of [
    [{status:0,stdout:''},'sandbox digest missing or mismatched',false],
    [{status:0,stdout:'f'.repeat(64)},'sandbox digest missing or mismatched',false],
    [{status:1,stderr:'Error: '+identity},identity,false],
    [{status:1,stderr:'unrecognized private diagnostic'},'sandbox command failed',false],
    [{status:null,error:{code:'ETIMEDOUT'}},'sandbox command interrupted',true],
  ]) {
    const config = options(t,()=>child);
    const seen = sandboxRead(process.execPath,config);
    assert.equal(seen.ok,false);
    assert.equal(seen.problem,expected);
    assert.equal(seen.cleanupUnconfirmed,uncertain);
    assert.deepEqual(readdirSync(config.parentDirectory),[]);
  }
});

test('CLI が回収不能なら版照会でも本検査でも一時領域の削除前に後続を停止する', t => {
  for (const stage of ['version','sandbox']) {
    const lab={root:temporary(t)};
    mkdirSync(path.join(lab.root,'control'));
    const parentDirectory=path.join(lab.root,'jobs');
    mkdirSync(parentDirectory);
    let launches=0, notifications=0;
    const config={
      parentDirectory,environment:()=>({SystemRoot:lab.root}),
      execute:(_,args)=>{
        launches++;
        if (args[0]==='--version' && stage==='sandbox') return {status:0,stdout:'codex-cli 1.0.0'};
        return {status:null,error:{code:'ETIMEDOUT'}};
      },
      onCleanupUnconfirmed:()=>{notifications++;blockCleanup(lab);},
      removeFixture:()=>{
        assert.throws(()=>requireCleanup(lab),/cleanup unverified/);
        throw Object.assign(new Error('fixture busy'),{code:'EBUSY'});
      },
    };
    requireCleanup(lab);
    assert.throws(()=>sandboxRead(process.execPath,config),{code:'EBUSY'});
    assert.equal(launches,stage==='version'?1:2);
    assert.equal(notifications,1);
    assert.throws(()=>requireCleanup(lab),/cleanup unverified/);
  }
});

test('版照会で不明な終了・出力超過・例外を検出した場合も次のコマンドを起動しない',t=>{
  for (const version of [{status:null},{status:0,signal:'SIGTERM'},{status:0,error:{code:'ENOBUFS'}},
    new Error('execution interrupted'),{status:1},{status:0,stdout:'not codex'}]) {
    const config=options(t,()=>assert.fail('sandbox started without verified version'));
    let blocked=0, calls=0;
    config.onCleanupUnconfirmed=()=>blocked++;
    config.execute=()=>{
      calls++;
      if (version instanceof Error) throw version;
      return version;
    };
    if (version instanceof Error) assert.throws(()=>sandboxRead(process.execPath,config),/execution interrupted/);
    else {
      const result=sandboxRead(process.execPath,config);
      assert.equal(result.ok,false);
      assert.equal(result.cleanupUnconfirmed,!!blocked);
      assert.equal(result.observedSha256,null);
    }
    assert.equal(calls,1);
    assert.equal(blocked,version.status==null||version.signal||version.error?1:0);
    assert.deepEqual(readdirSync(config.parentDirectory),[]);
  }
});

test('正の読取りがないと Preflight・Probe・Matrix は試行や仕事の記録を予約しない（模擬CLI）',{skip:process.platform !== 'win32'},t=>{
  const lab = path.join(temporary(t),'lab');
  // 認証のない合成lab。Node自身には Codex sandbox/app-server の実装がない。
  const runner = 'S-1-5-21-100-200-300-400';
  prepareLab(lab,'S-1-5-21-100-200-300-500',runner,process.execPath);
  for (const mode of ['Preflight','Probe','Matrix']) {
    const run = spawnSync(process.execPath,[path.join(source,'scripts/lib/harness-cli.mjs'),mode,lab,runner,
      process.execPath,'fixture','first'],{encoding:'utf8',windowsHide:true,timeout:30000});
    assert.equal(run.status,2,run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.mode,'SandboxRead');
    assert.equal(result.ok,false);
    assert.equal(result.observedSha256,null);
    assert.equal(existsSync(path.join(lab,'control','fixture')),false);
    assert.deepEqual(readdirSync(path.join(lab,'jobs')),[]);
  }
});
