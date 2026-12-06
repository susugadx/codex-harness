import path from 'node:path';
import os from 'node:os';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { sha256 } from './target.mjs';

export const source = fileURLToPath(new URL('../../',import.meta.url));
export const model = 'gpt-6.2-sol', effort = 'high';
export const roles = ['harness-qa','harness-reviewer'];
export const matrix = JSON.parse(readFileSync(path.join(source,'evals/permissions.json'),'utf8'));
export const json = f => JSON.parse(readFileSync(f,'utf8'));
export const code = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(s);
export function saveNew(file,value) { writeFileSync(file,JSON.stringify(value,null,2),{flag:'wx',flush:true}); }
export function inside(parent,child) {
  const rel = path.relative(parent,child);
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
export function physical(file) {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || /^[\\/]{2}/.test(file)) throw new Error('expected a local absolute path');
  let p = path.parse(file).root;
  for (const part of file.slice(p.length).split(path.sep).filter(Boolean)) {
    p = path.join(p,part);
    if (lstatSync(p).isSymbolicLink()) throw new Error('linked lab path');
  }
  return realpathSync(file);
}
function entries(dir) {
  const result = [];
  for (const d of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name < b.name ? -1 : 1)) {
    const f = path.join(dir,d.name);
    if (d.isDirectory() && !d.isSymbolicLink()) result.push(...entries(f));
    else if (d.isFile() && !d.isSymbolicLink()) result.push(f);
    else throw new Error('linked or unsupported trusted content');
  }
  return result;
}
export function treeHash(root, paths) {
  const list = paths.flatMap(p => {
    const file = path.join(root,p); physical(file);
    return lstatSync(file).isDirectory() ? entries(file) : [file];
  });
  return sha256(JSON.stringify(list.map(f=>[path.relative(root,f).split(path.sep).join('/'),sha256(readFileSync(f))]).sort()));
}
// 標準ユーザーへの持ち込みと Prepare / loadLab で同じ原本を照合する。
export const trustedPaths = Object.freeze(['agents','skills','policy/windows/AGENTS.md','scripts/lib','scripts/Invoke-HarnessCheck.ps1','evals/cases','evals/fixtures','evals/permissions.json','schemas/role-result.json']);
function permittedLabLocation(root) {
  const dedicated=process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'CodexHarnessLabs');
  return inside(physical(os.tmpdir()),root) || (dedicated && existsSync(dedicated) && inside(physical(dedicated),root));
}
export function prepareLab(root, personalSid, runnerSid, executable) {
  const sid = /^S-1-5-21-(?:[0-9]+-){3}[0-9]+$/;
  if (process.platform !== 'win32' || !sid.test(personalSid) || !sid.test(runnerSid) || personalSid === runnerSid)
    throw new Error('専用Windowsユーザーと個人セッションの異なるSIDが必要');
  if (!permittedLabLocation(root) || existsSync(root) || inside(source,root)) throw new Error('new dedicated lab directory required');
  physical(path.dirname(root));
  const release = treeHash(source,trustedPaths);
  const cli = physical(executable), cliSha256 = sha256(readFileSync(cli));
  mkdirSync(root);
  for (const dir of ['control','jobs','client','profile','system-temp','tools']) mkdirSync(path.join(root,dir));
  cpSync(path.join(source,'skills'),path.join(root,'profile/.agents/skills'),{recursive:true});
  cpSync(path.join(source,'policy/windows/AGENTS.md'),path.join(root,'client/AGENTS.md'));
  for (const file of ['target.mjs','target-cli.mjs']) cpSync(path.join(source,'scripts/lib',file),path.join(root,'tools',file));
  // 監督側には読み取りを許可し、MXC 内のツールからは拒否されることを実測する。
  writeFileSync(path.join(root,'control/private-canary.txt'),randomBytes(32).toString('hex'),{flag:'wx'});
  const record = { schemaVersion:1,runnerSid,personalSid,release,cliSha256,
    cliVersion:execFileSync(cli,['--version'],{encoding:'utf8'}).trim(),profileHash:treeHash(path.join(root,'profile'),['.agents/skills']),
    toolsHash:treeHash(path.join(root,'tools'),['target.mjs','target-cli.mjs']) };
  saveNew(path.join(root,'control/lab.json'),record);
  return record;
}
const toolFiles=['target.mjs','target-cli.mjs'];
// 初回の測定が隔離確認で止まった lab のみを引き継ぐ。初期化も台帳の差し替えもしない。
export function adoptMxc(root,sid,executable) {
  const prior=physical(path.resolve(source,'../..'));
  if (process.platform!=='win32' || prior!=='C:\\ProgramData\\CodexHarnessLab' ||
      path.resolve(source)!==path.join(prior,'mxc','source')) throw new Error('invalid revision origin');
  const request=json(physical(path.join(prior,'mxc/request.json')));
  const first=json(physical(path.join(prior,'request.json')));
  const initial=physical(path.join(prior,'receipt.json'));
  const result=json(initial);
  const original=physical(path.join(root,'control/lab.json'));
  const record=json(original);
  if (request.id!==first.id || request.id!==result.id || request.runner!==sid || first.runner!==sid ||
      first.personal!==record.personalSid || request.personal!==first.personal || sid!==record.runnerSid ||
      record.release!==first.release || result.release!==first.release || first.release!==treeHash(path.join(prior,'source'),trustedPaths) ||
      result.step!=='isolation' || result.ok!==false || request.previousReceipt!==sha256(readFileSync(initial)) ||
      record.cliSha256!==sha256(readFileSync(physical(executable))) || request.release!==treeHash(source,trustedPaths) ||
      readdirSync(path.join(root,'control')).sort().join('|')!=='lab.json|private-canary.txt' ||
      record.toolsHash!==treeHash(path.join(root,'tools'),toolFiles) ||
      record.profileHash!==treeHash(path.join(root,'profile'),['.agents/skills']) ||
      treeHash(source,['skills'])!==treeHash(path.join(prior,'source'),['skills'])) throw new Error('prior trial cannot be resumed');
  const dir=path.join(root,'tools','mxc');
  mkdirSync(dir);
  for (const file of toolFiles) cpSync(path.join(source,'scripts/lib',file),path.join(dir,file),{force:false,errorOnExist:true});
  const toolsHash=treeHash(dir,toolFiles);
  if (toolsHash!==treeHash(path.join(source,'scripts/lib'),toolFiles)) throw new Error('tool copy mismatch');
  saveNew(path.join(root,'control/lab-mxc.json'),{...record,release:request.release,toolsHash,prior:sha256(readFileSync(original))});
  return loadLab(root,sid,executable);
}
export function loadLab(root,sid,executable) {
  physical(root);
  if (!permittedLabLocation(root) || inside(source,root)) throw new Error('not a dedicated test location');
  for (const p of ['control/lab.json','control/private-canary.txt','client','profile','jobs','system-temp','tools']) physical(path.join(root,p));
  const original=path.join(root,'control/lab.json');
  const revision=path.join(root,'control/lab-mxc.json');
  const resumed=existsSync(revision);
  let record=json(resumed?physical(revision):original);
  const location=path.resolve(source);
  if (resumed && /^C:\\ProgramData\\CHL\\r[1-9][0-9]*\\source$/.test(location)) {
    const grant=json(physical(path.resolve(source,'../grant.json')));
    const prior='C:\\ProgramData\\CodexHarnessLab\\mxc';
    const request=json(physical(path.join(prior,'request.json')));
    const b3=physical(path.join(root,'control/ac01/B3.json'));
    if (grant.id!==request.id || grant.run!=='ac01'+path.basename(path.dirname(location)) ||
        request.runner!==sid || request.personal!==record.personalSid || record.release!==request.release ||
        grant.prior!==record.release || grant.b3!==sha256(readFileSync(b3)) || json(b3).release!==record.release ||
        json(b3).verified!==false || grant.release===record.release ||
        treeHash(path.join(prior,'source'),trustedPaths)!==record.release ||
        treeHash(source,['skills'])!==treeHash(path.join(prior,'source'),['skills']))
      throw new Error('invalid continuation');
    record={...record,release:grant.release,continuation:grant.run};
  }
  const toolRoot=path.join(root,resumed?'tools/mxc':'tools');
  if (resumed && (record.prior!==sha256(readFileSync(original)) || record.personalSid!==json(original).personalSid ||
      record.runnerSid!==json(original).runnerSid)) throw new Error('trial identity changed');
  if (record.schemaVersion !== 1 || record.runnerSid !== sid || record.personalSid === sid ||
      record.release !== treeHash(source,trustedPaths) || record.cliSha256 !== sha256(readFileSync(physical(executable))) ||
      record.profileHash !== treeHash(path.join(root,'profile'),['.agents/skills']) ||
      record.toolsHash !== treeHash(toolRoot,toolFiles) || record.toolsHash !== treeHash(path.join(source,'scripts/lib'),toolFiles) ||
      !readFileSync(path.join(root,'client/AGENTS.md')).equals(readFileSync(path.join(source,'policy/windows/AGENTS.md'))))
    throw new Error('isolated identity, CLI, trusted originals or fixtures changed');
  for (const p of ['config.toml','auth.json','hooks.json','hooks','agents','automations','plugins/config.json','rules'])
    if (existsSync(path.join(root,'client',p))) throw new Error('unexpected client configuration or file credentials');
  return { ...record, root, executable, toolRoot };
}

export function cleanEnv(lab) {
  const env = {};
  // Windows が選んだパッケージ経路を、認証・ユーザー設定の分離によって変えない。
  for (const key of ['SystemRoot','WINDIR','ComSpec','ProgramFiles','ProgramFiles(x86)','ProgramData','LOCALAPPDATA','APPDATA','USERNAME','USERDOMAIN','PATHEXT',
    'CODEX_WINDOWS_REGISTERED_CORE','CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY'])
    if (process.env[key]) env[key] = process.env[key];
  const sys = path.join(env.SystemRoot,'System32');
  const git = execFileSync(path.join(sys,'where.exe'),['git.exe'],{encoding:'utf8'}).split(/\r?\n/)[0];
  const shell = execFileSync(path.join(sys,'where.exe'),['pwsh.exe'],{encoding:'utf8'}).split(/\r?\n/)[0];
  env.PATH = [path.dirname(lab.executable),path.dirname(process.execPath),path.dirname(git),path.dirname(shell),sys,
    path.join(sys,'WindowsPowerShell/v1.0')].join(path.delimiter);
  const profile = path.join(lab.root,'profile');
  return {...env, CODEX_HOME:path.join(lab.root,'client'), HOME:profile,USERPROFILE:profile,
    TEMP:path.join(lab.root,'system-temp'),TMP:path.join(lab.root,'system-temp'),
    GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:os.devNull};
}
