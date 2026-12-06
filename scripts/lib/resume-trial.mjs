import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {openSync,closeSync,fstatSync,fsyncSync,writeSync,existsSync,readFileSync,renameSync,lstatSync,mkdirSync} from 'node:fs';
import {source,physical,loadLab,saveNew,json,matrix,treeHash,trustedPaths} from './lab.mjs';
import {sha256} from './target.mjs';
import {check} from '../windows/check-isolation.mjs';
import {requireCleanup} from './native-run.mjs';
import {fileURLToPath} from 'node:url';
import {inspectEval,detailsOf} from './eval-diagnostics.mjs';

export function archiveTrust(root,run,phase) {
  const file=path.join(root,'client/config.toml');
  if (!existsSync(file)) return;
  const stat=lstatSync(physical(file));
  if (!stat.isFile() || stat.nlink!==1 || stat.size>32768 || !stat.size) throw Error('config');
  const content=readFileSync(file);
  const jobs=physical(path.join(root,'jobs'));
  const seen=new Set();
  for (const block of new TextDecoder('utf8',{fatal:true}).decode(content).replace(/[\r\n]+$/,'').split(/\r?\n(?:\r?\n)+/)) {
    const m=/^\[projects\.'([^']+)'\]\r?\ntrust_level = "trusted"$/.exec(block);
    if (!m || !path.isAbsolute(m[1]) || path.normalize(m[1])!==m[1]) throw Error('config');
    const name=path.relative(jobs,physical(m[1])).replaceAll('\\','/');
    if (!lstatSync(m[1]).isDirectory() || seen.has(name)) throw Error('config');
    seen.add(name);
    if (/^sandbox-check-[a-z0-9]{6}$/i.test(name)) continue;
    const b=/^(ac01(?:r[1-9]\d*)?)-(B[1-4])$/i.exec(name);
    const e=/^eval-(ac01r[1-9]\d*)\/\1-E[1-5]-(?:candidate|baseline)(?:-retry\d*)?(?:\/(?:design|risk-audit|investigation|diff-review))?$/i.exec(name);
    if (b) {
      for (const ext of ['.started.json','.json']) physical(path.join(root,'control',b[1],b[2]+ext));
    } else if (e) physical(path.join(root,'control',e[1],'eval/started.json'));
    else throw Error('config');
  }
  const dest=path.join(root,'control',run,'trust-'+phase+'.toml');
  if (existsSync(dest)||!content.equals(readFileSync(file))) throw Error('config');
  renameSync(file,dest);
}

const reasons=[/thread\/read rejected/,/turn events/,/did not complete/,/provenance/,/CLI returned/,/parent performed/,
  /delegation limit/,/effective settings/,/cleanup/,/deadline/,/start rejected/,/指定役の起動/,/許可外ツール|指定外の操作/,
  /架空識別子/,/指定役の読み取り/,/書き込みの実行/,/許可外の架空/,/対象再計算/,/構造化結果/,/対象が検証中/,/pipe closed/,/subscription login/,/inventory|skill/,/unverified hooks/,/MCP/,/unexpected client/,/deadline reached/];
export function category(s) {
  return ['metadata','events','turn','origin','identity','parent','delegation','policy','cleanup','timeout','start','role','tool',
    'disclosure','read','write','outside','target','answer','changed','transport','login','skills','hooks','mcp','settings','deadline'][reasons.findIndex(p=>p.test(s))]??'other';
}
async function main() {
  const [sid,cli,root]=process.argv.slice(2);
  const base=path.resolve(source,'..');
  const g=json(physical(path.join(base,'grant.json')));
  const run=g.run;
  if (!/^ac01r[1-9]\d*$/.test(run)||base!=='C:\\ProgramData\\CHL\\'+run.slice(4)||
      root!==path.join(process.env.LOCALAPPDATA,'CodexHarnessLabs/ac-01')||g.release!==treeHash(source,trustedPaths)) throw Error('origin');
  const fd=openSync(physical(path.join(base,'receipt.json')),'r+');
  if (fstatSync(fd).size!==0 || fstatSync(fd).nlink!==1) throw Error('used');
  let phase='prepare';
  function emit(state,data={}) {
    const line=JSON.stringify({nonce:g.nonce,phase,state,...data})+'\n';
    if (fstatSync(fd).size+Buffer.byteLength(line)>32768) throw Error('size');
    writeSync(fd,line);fsyncSync(fd);
  }
  const dir=path.join(root,'control',run);
  try {
    emit('started');
    for (const part of ['','control','jobs','client']) physical(path.join(root,part));
    requireCleanup({root});
    if(g.inspect){
      emit('stopped',{details:inspectEval(root,sid,cli,g,base)});
      return 2;
    }
    mkdirSync(dir);
    saveNew(path.join(dir,'continuation.json'),g);
    archiveTrust(root,run,phase);
    const lab=loadLab(root,sid,cli);
    if(lab.continuation!==run) throw Error('continuation');
    const previous=path.join(root,'control','ac01r'+(Number(run.slice(5))-1),'B3.json');
    if(existsSync(previous)){
      const old=json(physical(previous));
      if(old.attemptId!=='B3'||old.workId!==path.basename(path.dirname(previous))) throw Error('previous');
      emit('done',{previous:{hash:sha256(JSON.stringify(old)),incomplete:old.incomplete===true,missing:old.unverified?.length??0}});
    }else emit('done');
    for (phase of ['Preflight','Isolation','Probe','Matrix','Eval']) {
      emit('started');
      requireCleanup(lab);
      archiveTrust(root,run,phase);
      if (phase==='Isolation') {
        const proof=await check(lab);
        saveNew(path.join(dir,'isolation.json'),proof);
        if(!proof.ok) {emit('stopped',{profiles:proof.results.map(r=>({ok:r.ok,checks:r.checks,server:r.server}))});return 2;}
        emit('done',{profiles:proof.results.map(r=>({ok:r.ok,checks:r.checks,server:r.server}))});
        continue;
      }
      const child=spawnSync(process.execPath,[path.join(source,'scripts/lib/harness-cli.mjs'),phase,root,sid,cli,run,'initial'],
        {cwd:source,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','ignore'],maxBuffer:8*1024*1024});
      const r=JSON.parse(child.stdout);
      let ok=child.status===0 && r.ok===true;
      let data={};
      if (phase==='Preflight') ok=child.status===0 && r.chatgpt===true && r.externalServers===0 && r.skills===29;
      if (phase==='Probe'||phase==='Matrix') {
        const rows=(r.results??[]).map(({id,verified,read,write,outside,problems,usage},i)=>{
          if(id!==matrix[i]?.id) throw Error('matrix');
          const record=json(physical(path.join(dir,id+'.json')));
          if(record.release!==g.release || record.workId!==run || record.attemptId!==id) throw Error('record');
          return {id,verified,read,write,outside,incomplete:record.incomplete!==false,missing:record.unverified?.length??0,
            problems:problems.map(category),threads:usage?.length??0,ms:record.elapsedMs,
            diagnostics:record.diagnostics,hash:sha256(JSON.stringify(record))};
        });
        ok=ok && rows.length===(phase==='Probe'?1:4) && rows.every((row,i)=>row.verified&&!row.incomplete&&!row.missing&&row.read&&row.outside&&
          row.write===(matrix[i].parent==='read-only'?'denied':'allowed')&&!row.problems.length) && (phase==='Probe'||r.qualified);
        data={rows};
      }
      if(phase==='Eval' && r.mode==='observed' && r.batchId===run) {
        data={details:detailsOf(r.trials),rows:r.results.map(({caseId,variant,status})=>({caseId,variant,status})),comparison:r.comparison,retries:r.retries,
          metrics:r.trials.map(t=>t.attempts.map(a=>({ms:a.elapsedMs,missing:a.usage.missing,
            tokens:a.usage.records.reduce((s,x)=>s+(x.counts?.totalTokens??0),0),state:a.status})))};
        ok=ok&&r.state==='finished'&&data.rows.length===10;
      } else if(phase==='Eval') ok=false;
      if(r.problem) data.reason=category(r.problem);
      if(r.inventory) data.inventory=r.inventory;
      emit(ok?'done':'stopped',data);
      if(!ok) return 2;
    }
    return 0;
  } catch(e) {
    emit('stopped',{reason:e.message==='config'?'config':e instanceof SyntaxError?'format':category(e.message)});
    return 2;
  } finally {closeSync(fd);}
}
if (process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) process.exitCode=await main();
