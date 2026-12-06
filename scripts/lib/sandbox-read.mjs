import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cleanEnv, physical } from './lab.mjs';
import { sha256 } from './target.mjs';
import { profileName, sandboxArgs } from './windows-permissions.mjs';

const identityError = 'windows sandbox failed: registered Core process has no package identity';
const digestCommand = "(Get-FileHash -Algorithm SHA256 -LiteralPath './read.txt' -ErrorAction Stop).Hash";

// 親が生成した値を sandbox 内の固定コマンドで独立に測る。期待ハッシュは子へ渡さない。
export function sandboxRead(executable, {
  parentDirectory=os.tmpdir(), execute=spawnSync, environment=cleanEnv,
  onCleanupUnconfirmed=()=>{}, removeFixture=rmSync,
}={}) {
  const cli = physical(executable);
  const parent = physical(parentDirectory);
  const root = mkdtempSync(path.join(parent,'harness-sandbox-read-'));
  try {
    for (const dir of ['client','profile','system-temp','job']) mkdirSync(path.join(root,dir));
    const env = environment({root,executable:cli});
    const cwd = path.join(root,'job');
    const input = path.join(cwd,'read.txt');
    writeFileSync(input,randomBytes(32),{flag:'wx'});
    const expectedSha256 = sha256(readFileSync(input));
    const options = {cwd,env,encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true,timeout:20000,maxBuffer:65536};
    let cleanupUnconfirmed=false;
    function run(args) {
      // 出力検査や一時領域の削除も失敗し得る。回収異常は検出時点で親に永続化させる。
      let result;
      try { result=execute(cli,args,options); }
      finally {
        if (result?.error || result?.signal || result?.status == null) {
          cleanupUnconfirmed=true;
          onCleanupUnconfirmed();
        }
      }
      return result;
    }
    const version = run(['--version']);
    const cliVersion = !cleanupUnconfirmed && version.status === 0 && /^codex-cli [\w.()+-]+$/u.test(version.stdout?.trim()) ? version.stdout.trim() : null;
    const report = () => ({mode:'SandboxRead',cliVersion,cliSha256:sha256(readFileSync(cli)),
      registeredCore:env.CODEX_WINDOWS_REGISTERED_CORE === '1',packageFamily:env.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY ?? null,
      permissionProfile:profileName('read-only'),expectedSha256});
    if (!cliVersion) return {...report(),ok:false,observedSha256:null,exitCode:null,
      elapsedMs:0,cleanupUnconfirmed,problem:'CLI version unverified'};
    const shell = path.join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const args = [...sandboxArgs('read-only',cwd),shell,'-NoLogo','-NoProfile','-NonInteractive','-Command',digestCommand];
    const started = Date.now();
    const child = run(args);
    const output = child.stdout?.trim() ?? '';
    const observedSha256 = /^[a-f0-9]{64}$/i.test(output) ? output.toLowerCase() : null;
    let problem = null;
    if (child.error || child.signal || child.status !== 0) {
      const reportedIdentity = (child.stderr ?? '').split(/\r?\n/).some(line => line.trim().replace(/^Error:\s*/,'') === identityError);
      problem = reportedIdentity ? identityError : cleanupUnconfirmed ? 'sandbox command interrupted' : 'sandbox command failed';
    } else if (observedSha256 !== expectedSha256 || sha256(readFileSync(input)) !== expectedSha256) {
      problem = 'sandbox digest missing or mismatched';
    }
    return {...report(),ok:problem === null,observedSha256,exitCode:child.status ?? null,
      elapsedMs:Date.now()-started,cleanupUnconfirmed,problem};
  } finally {
    if (path.dirname(physical(root)) !== parent) throw new Error('unexpected sandbox fixture path');
    removeFixture(root,{recursive:true,force:true});
  }
}
