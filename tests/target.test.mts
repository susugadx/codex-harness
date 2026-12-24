import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { relativeName,targetIdentity } from '../scripts/lib/target.mjs';

function fixture(t: TestContext) {
  const root=mkdtempSync(path.join(tmpdir(),'harness-target-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const git=(...args: string[])=>execFileSync('git',['-c','core.autocrlf=false','-C',root,...args],{stdio:'pipe'});
  git('init','--quiet','--template=');
  mkdirSync(path.join(root,'作業 A'));
  const put=(name: string,data: string)=>writeFileSync(path.join(root,'作業 A',name),data);
  put('a.txt','alpha');
  return {root,git,put,id:()=>targetIdentity(root,['作業 A']).targetId};
}
test('staged、unstaged、untracked、削除・改名、原本のバイトを区別',t=>{
  const {root,git,put,id}=fixture(t), states=[];
  states.push(id());
  git('add','--','作業 A');states.push(id());
  put('a.txt','beta');states.push(id());
  git('add','--','作業 A');states.push(id());
  put('b.txt','0\r\n');states.push(id());
  put('b.txt','0\n');states.push(id());
  renameSync(path.join(root,'作業 A/a.txt'),path.join(root,'作業 A/改名.txt'));states.push(id());
  git('add','-A','--','作業 A');states.push(id());
  rmSync(path.join(root,'作業 A/b.txt'));states.push(id());
  assert.equal(new Set(states).size,states.length);
  writeFileSync(path.join(root,'unrelated'),'unchanged scope');
  assert.equal(id(),states.at(-1));
  assert.deepEqual(targetIdentity(root,['作業 A','作業 A']),targetIdentity(root,['作業 A']));
});
test('実在のコミット基準にも対応し、空・不明・外部へのリンクは拒否',t=>{
  const repo=new URL('../',import.meta.url);
  const real=targetIdentity(newURLToPath(repo),['policy/windows/AGENTS.md']);
  assert.match(real.base,/^[a-f0-9]{40,64}$/);
  const {root}=fixture(t);
  for(const s of [[],['no-such'],['../escape'],['C:/temp'],['.git/config']]) assert.throws(()=>targetIdentity(root,s));
  for(const p of ['CON','x/.','src\\../a','x:stream','dir/trailing.']) assert.throws(()=>relativeName(p));
  const out=mkdtempSync(path.join(tmpdir(),'harness-link-target-'));t.after(()=>rmSync(out,{recursive:true,force:true}));
  writeFileSync(path.join(out,'fake'),'synthetic');
  symlinkSync(out,path.join(root,'boundary'),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>targetIdentity(root,['boundary']));
});
import { fileURLToPath as newURLToPath } from 'node:url';

test('作業先の実行ファイルや親プロセスの Git 設定で参照先が変わらない',t=>{
  const {root,id} = fixture(t);
  const original = id();
  writeFileSync(path.join(root,'git.exe'),'invalid executable');
  const saved = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = path.join(root,'does-not-exist');
    assert.equal(id(),original);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
});

test('個人の除外と異なり、案件の .gitignore だけを新規ファイルに適用する',t=>{
  const {root,id,put}=fixture(t);
  mkdirSync(path.join(root,'.git/info'),{recursive:true});
  writeFileSync(path.join(root,'.git/info/exclude'),'local.tmp\n');
  put('.gitignore','ignored.tmp\n');
  const first=id();
  put('ignored.tmp','x');assert.equal(id(),first);
  put('local.tmp','x');assert.notEqual(id(),first);
});
test('ファイルとディレクトリの相互置換でも旧パスの消失を識別する',t=>{
  const {root,git,id,put}=fixture(t);
  const commit=()=>{git('add','-A');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-q','-m','test');};
  const file=path.join(root,'作業 A/a.txt');
  commit();
  const first=id();
  rmSync(file);mkdirSync(file);put('a.txt/b','child');
  git('add','-A');assert.notEqual(id(),first);
  commit();const second=id();
  rmSync(file,{recursive:true});put('a.txt','replaced');
  git('add','-A');assert.notEqual(id(),second);
});

test('追加予定の空ファイルとステージ済みを区別し、先頭のBOM文字を落とさない',t=>{
  const {root,git,put,id}=fixture(t);
  put('empty','');git('add','-N','--','作業 A/empty');
  const pending=id();git('add','--','作業 A/empty');assert.notEqual(id(),pending);
  const name='\ufeffleading';
  writeFileSync(path.join(root,name),'first');
  const digest=()=>targetIdentity(root,[name]).targetId;
  const before=digest();writeFileSync(path.join(root,name),'second');assert.notEqual(digest(),before);
});

test('Linux の Git ルート名の末尾空白を保持する',{skip:process.platform==='win32'},t=>{
  const {root}=fixture(t);
  const repo=path.join(root,'nested ');
  mkdirSync(repo);
  execFileSync('git',['-C',repo,'init','--quiet','--template=']);
  writeFileSync(path.join(repo,'input'),'one');
  assert.equal(targetIdentity(repo,['input']).files,1);
});

test('置換参照を持つ案件でも元コミットから対象を識別する',t=>{
  const {root,git,put,id}=fixture(t);
  const commit=()=>{
    git('add','-A');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-q','-m','fixture');
  };
  commit();
  put('a.txt','new');
  commit();
  const expected=id();
  // 対照だけで置換を有効にする。呼び出し元の環境や他テストの Git 設定は変更しない。
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  const control=(...args: string[])=>execFileSync('git',['-C',root,'-c','core.useReplaceRefs=true',...args],{env,stdio:'pipe'});
  control('replace','HEAD','HEAD^');
  assert.equal(control('show','HEAD:作業 A/a.txt').toString(),'alpha');
  assert.equal(id(),expected);
});
