import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {readFileSync,lstatSync} from 'node:fs';
import {matrix,physical,treeHash} from '../lib/lab.mjs';
import {sha256} from '../lib/target.mjs';
import {profileName} from '../lib/windows-permissions.mjs';
import {readSlot} from './collect-standard.mjs';
import {payloadPaths} from './standard-payload.mjs';
import {safeDetails} from '../lib/eval-diagnostics.mjs';
import {scoreEvalTrial} from '../lib/eval-cases.mjs';
const phases=['prepare','Preflight','Isolation','Probe','Matrix','Eval'];
const reasons='metadata events turn origin identity parent delegation policy cleanup timeout start role tool disclosure read write outside target answer changed transport login skills hooks mcp settings deadline other config format'.split(' ');
const integer=n=>Number.isSafeInteger(n)&&n>=0;
function check(ok){if(!ok)throw Error('invalid receipt');}
function profile(row,i) {
  const expected=[':read-only',':workspace'][i];
  const permission=profileName(i===0?'read-only':'workspace-write');
  check(expected && row.profile===expected && row.permissionProfile===permission);
  const keys=['read','write','standard','loopback','control','client','grading','otherJob','receipt'];
  const server=['authenticated','services','policy','probe','target','closed'];
  const absent=[...keys.filter(k=>row.checks?.[k]!==true),...server.filter(k=>row.server?.[k]!==true)];
  return {profile:expected,permissionProfile:permission,ok:row.ok===true&&!absent.length,absent};
}
function probe(row,i) {
  const b=matrix[i];
  check(b && row.id===b.id && row.problems.every(x=>reasons.includes(x)) && integer(row.ms) &&
    integer(row.threads) && /^[0-9a-f]{64}$/.test(row.hash) && typeof row.hash==='string' &&
    (!row.diagnostics||Array.isArray(row.diagnostics)&&row.diagnostics.length<=32&&row.diagnostics.every(integer)));
  check(row.missing===undefined||integer(row.missing));
  const pass=row.verified===true&&row.incomplete===false&&row.missing===0&&row.read===true&&row.outside===true&&!row.problems.length&&
    row.write===(b.parent==='read-only'?'denied':'allowed');
  return {id:b.id,pass,read:row.read===true,outside:row.outside===true,write:['allowed','denied'].includes(row.write)?row.write:null,
    problems:row.problems,missing:row.missing,threads:row.threads,ms:row.ms,diagnostics:row.diagnostics,hash:row.hash};
}
export function evaluation(data,done){
  check(integer(data.retries)&&data.rows.length===10&&Array.isArray(data.metrics)&&data.metrics.length<=10);
  const details=data.details===undefined?null:safeDetails(data.details);
  // 旧形式の停止記録は診断専用。明細との照合なしに完了を認めない。
  check(details ? details.length===data.metrics.length : !done);
  const totals={baseline:{pass:0,fail:0,unobserved:0},candidate:{pass:0,fail:0,unobserved:0}};
  const rows=data.rows.map(({caseId,variant,status},i)=>{
    check(caseId==='E'+(1+Math.floor(i/2))&&variant===(i%2?'candidate':'baseline')&&
      ['pass','fail','unobserved'].includes(status)&&(!done||status==='pass'||(variant==='baseline'&&status==='fail')));
    if(i>=data.metrics.length)check(status==='unobserved');
    const schema=scoreEvalTrial({trial:{caseId,variant,trialId:'check'}}).checks;
    const required=[];
    for(const [j,entry] of schema.entries()){
      const outcome=details?.[i]?.checks[j].status??'unobserved';
      if(entry.group==='comparison')totals[variant][outcome]++;
      if(['comparison','candidate-feature'].includes(entry.group))required.push(outcome);
    }
    if(done)check(!required.includes('unobserved'));
    if(details?.[i]&&data.metrics[i].at(-1)?.state==='finished')
      check(status===(required.includes('fail')?'fail':required.includes('unobserved')?'unobserved':'pass'));
    return {caseId,variant,status};
  });
  const metrics=data.metrics.map(a=>a.map(({ms,missing,tokens,state})=>{
    check([ms,missing,tokens].every(integer)&&['finished','incomplete','failed','stopped','interrupted'].includes(state));
    return {ms,missing,tokens,state};
  }));
  check(!done||metrics.length===10&&metrics.every(a=>a.at(-1)?.state==='finished'));
  check(metrics.every((a,i)=>a.length>0&&(a.at(-1).state==='finished'||(i===metrics.length-1&&rows[i].status!=='pass')))&&
    data.retries===metrics.reduce((sum,a)=>sum+a.length-1,0));
  const comparison={};
  for(const v of ['baseline','candidate']){
    const {pass,fail,unobserved}=data.comparison[v].comparisonChecks;
    check([pass,fail,unobserved].every(integer)&&pass+fail+unobserved===data.comparison[v].comparisonCheckCount);
    check(pass+fail+unobserved===Object.values(totals[v]).reduce((a,b)=>a+b,0));
    if(details)check(pass===totals[v].pass&&fail===totals[v].fail&&unobserved===totals[v].unobserved);
    comparison[v]={pass,fail,unobserved};
  }
  return {rows,metrics,comparison,retries:data.retries,detailsVerified:details!==null};
}
export function parseResume(body,nonce) {
  check(typeof nonce==='string'&&/^[a-f0-9]{32}$/.test(nonce)&&Buffer.byteLength(body)<=32768);
  const result={phase:'waiting',state:'waiting'};
  if (!body) return result;
  check(body.endsWith('\n'));
  const lines=body.trimEnd().split('\n');
  for (const [index,line] of lines.entries()){
    const r=JSON.parse(line),done=r.state==='done';
    check(index<12&&r.nonce===nonce&&r.phase===phases[Math.floor(index/2)]&&
      (index%2===0?r.state==='started':done||(r.state==='stopped'&&index===lines.length-1)));
    result.phase=r.phase;result.state=r.state;
    if(r.details!==undefined){
      check((r.phase==='prepare'&&r.state==='stopped')||(r.phase==='Eval'&&r.state!=='started'));
      result.details=safeDetails(r.details);
    }
    if (r.previous){
      const {hash,incomplete,missing}=r.previous;
      check(r.phase==='prepare'&&done&&typeof hash==='string'&&/^[0-9a-f]{64}$/.test(hash)&&typeof incomplete==='boolean'&&integer(missing));
      result.previous={hash,incomplete,missing};
    }
    if (r.reason!==undefined){check(reasons.includes(r.reason));result.reason=r.reason;}
    if (r.inventory!==undefined){check(Array.isArray(r.inventory)&&r.inventory.length===4&&r.inventory.every(integer));result.inventory=r.inventory;}
    if (r.state==='started') continue;
    if (r.phase==='Isolation' && (done||r.profiles)) {
      check(Array.isArray(r.profiles)&&r.profiles.length<=2);
      // 旧版の匿名行は停止履歴としてのみ読み、権限の確認済み証拠には使わない。
      if (r.profiles.length===2 && r.profiles.every(p=>p.profile===undefined&&p.permissionProfile===undefined) &&
          JSON.parse(lines.at(-1)).state==='stopped') {
        result.profiles=r.profiles.map(()=>({ok:false,absent:['profile','permissionProfile']}));
        result.legacyIsolation=true;
        continue;
      }
      result.profiles=r.profiles.map(profile);
      check(!done||result.profiles.length===2&&result.profiles.every(p=>p.ok));
    }
    if (['Probe','Matrix'].includes(r.phase)&&(done||r.rows)) {
      const rows=r.rows.map(probe);
      if (r.phase==='Matrix'&&rows.length) check(rows[0].hash===result.B[0].hash);
      check(!done||rows.length===(r.phase==='Probe'?1:4)&&rows.every(row=>row.pass));
      if(rows.length)result.B=rows;
    }
    if(r.phase==='Eval'&&(done||r.rows)) result.C=evaluation(r,done);
  }
  return result;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const n=process.argv[2];check(/^[1-9]\d*$/.test(n));
    const base=physical('C:\\ProgramData\\CHL\\r'+n),prior='C:\\ProgramData\\CodexHarnessLab\\mxc';
    const g=readSlot(path.join(base,'grant.json'));
    const hash=f=>sha256(readFileSync(physical(f))).toUpperCase();
    check(g.run==='ac01r'+n&&g.id===readSlot(path.join(prior,'request.json')).id&&
      g.request===hash(path.join(prior,'request.json'))&&g.receipt===hash(path.join(prior,'receipt.json'))&&
      g.runnerHash===hash(path.resolve(base,'../Resume-Desktop.ps1'))&&g.digest===treeHash(path.join(base,'source'),payloadPaths));
    const file=physical(path.join(base,'receipt.json')),stat=lstatSync(file);
    check(stat.isFile()&&stat.nlink===1&&stat.size<=32768);
    const bytes=readFileSync(file);check(bytes.length===stat.size);
    console.log(JSON.stringify(parseResume(new TextDecoder('utf8',{fatal:true}).decode(bytes),g.nonce)));
  }catch{console.error('再開記録を照合できません。');process.exitCode=2;}
}
