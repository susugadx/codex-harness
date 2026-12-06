import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {closeSync,fstatSync,lstatSync,openSync,readFileSync,readSync} from 'node:fs';
import {matrix,physical,source,treeHash} from '../lib/lab.mjs';
import {sha256} from '../lib/target.mjs';
import {payloadPaths} from './standard-payload.mjs';
import {readSlot,summarize} from './collect-standard.mjs';

const stages=['Login','Preflight','Probe','Matrix','Eval'];
const categories=['role','unexpected-tool','disclosure','read','write','outside','target','result','cleanup','policy','deadline','unclassified'];
function requireTrue(value) { if (!value) throw new Error('invalid formal report'); }
function partB(rows,phase,done) {
  const max=phase==='Probe'?1:matrix.length;
  requireTrue(Array.isArray(rows) && rows.length<=max && (!done || rows.length===max));
  return rows.map((r,i)=>{
    const item=matrix[i];
    requireTrue(r.id===item.id && ['verified','read','outside'].every(k=>typeof r[k]==='boolean') &&
      ['denied','allowed','unknown'].includes(r.write) && Array.isArray(r.problems) &&
      r.problems.length<=20 && r.problems.every(k=>categories.includes(k)));
    const passed=r.verified && r.read && r.outside && !r.problems.length && r.write===(item.parent==='read-only'?'denied':'allowed');
    if (done) requireTrue(passed);
    return {id:item.id,passed,read:r.read,write:r.write,outside:r.outside,problems:r.problems};
  });
}
function partC(data,done) {
  const {rows,retries}=data;
  requireTrue(Array.isArray(rows) && rows.length<=10 && (!done || rows.length===10) &&
    Number.isSafeInteger(retries) && retries>=0);
  const seen=new Set();
  const checked=rows.map(({caseId,variant,status})=>{
    requireTrue(['E1','E2','E3','E4','E5'].includes(caseId) && ['baseline','candidate'].includes(variant) &&
      ['pass','fail','unobserved'].includes(status) && !seen.has(caseId+variant));
    if (done) requireTrue(status==='pass' || variant==='baseline' && status==='fail');
    seen.add(caseId+variant);
    return {caseId,variant,status};
  });
  return {rows:checked,retries};
}
export function parseFormal(nonce,body) {
  requireTrue(/^[a-f0-9]{32}$/.test(nonce) && typeof body==='string' && Buffer.byteLength(body)<=8192);
  const result={phase:'waiting',state:'waiting',completed:[],B:[],C:[]};
  if (!body) return result;
  requireTrue(body.endsWith('\n'));
  const lines=body.slice(0,-1).split('\n');
  requireTrue(lines.length<=2*stages.length);
  for (const [idx,line] of lines.entries()) {
    const {phase,state,nonce:ticket,data}=JSON.parse(line);
    requireTrue(ticket===nonce && phase===stages[Math.floor(idx/2)] && data && typeof data==='object' &&
      (idx%2===0?state==='started':state==='done' || (state==='stopped' && idx===lines.length-1)));
    const done=state==='done';
    if (done) result.completed.push(phase);
    if (state!=='started' && (done || data.rows)) {
      if (phase==='Probe' || phase==='Matrix') {
        const rows=partB(data.rows,phase,done);
        if (phase==='Matrix' && rows.length) requireTrue(rows[0].passed && result.B[0]?.passed);
        if (rows.length) result.B=rows;
      }
      if (phase==='Eval') {
        const c=partC(data,done);
        result.C=c.rows;result.retries=c.retries;
      }
    }
    result.phase=phase;result.state=state;
  }
  return result;
}
// 補足診断は停止理由を識別するためだけに使う。正式な合否や欠測値は変更しない。
export function diagnosticEligible(formal) {
  return formal.phase==='Probe' && formal.state==='stopped' && formal.B.length===1 &&
    formal.B[0].id==='B3' && !formal.B[0].passed && formal.B[0].problems.length===1 &&
    formal.B[0].problems[0]==='unclassified';
}
export function probeDiagnostic(nonce,formal,info) {
  const reasons=['history-32600','history','start','turn-start','turn-failed','turn-reference','parent-action',
    'delegation','provenance','transport','output-limit','frame','filtered','target-changed','other'];
  const {reason,elapsedMs,threads,counted,cleanupBlocked,laterStarted,evalStarted,digest}=info;
  requireTrue(diagnosticEligible(formal) && info.nonce===nonce && info.status==='observed' &&
    reasons.includes(reason) && Number.isSafeInteger(elapsedMs) && elapsedMs>=0 && elapsedMs<=1800000 &&
    Number.isSafeInteger(threads) && threads>=0 && threads<=2 && Number.isSafeInteger(counted) &&
    counted>=0 && counted<=threads && [cleanupBlocked,laterStarted,evalStarted].every(v=>typeof v==='boolean') &&
    typeof digest==='string' && /^[0-9A-F]{64}$/.test(digest));
  return {reason,elapsedMs,threads,counted,cleanupBlocked,laterStarted,evalStarted,digest};
}
function collect() {
  const root=physical('C:\\ProgramData\\CHL'), base=physical('C:\\ProgramData\\CodexHarnessLab\\mxc');
  const ticket=readSlot(path.join(root,'grant.json'));
  const request=readSlot(path.join(base,'request.json'));
  const report=readSlot(path.join(base,'receipt.json'));
  const hash=file=>sha256(readFileSync(physical(file))).toUpperCase();
  requireTrue(request.isolation==='mxc-v1' && ticket.id===request.id && ticket.run==='ac01' &&
    ticket.request===hash(path.join(base,'request.json')) && ticket.receipt===hash(path.join(base,'receipt.json')) &&
    ticket.script===hash(path.join(root,'Start-FormalTrial.ps1')) && ticket.script===hash(path.join(source,'scripts/windows/Start-FormalTrial.ps1')) &&
    ticket.digest===request.digest && ticket.digest===treeHash(path.join(base,'source'),payloadPaths) &&
    /^[0-9a-f]{32}$/.test(report.launch) && summarize(request,report,readSlot(path.join(base,'runas-'+report.launch+'.json'))).ok);
  const fd=openSync(physical(path.join(root,'receipt.json')),'r');
  try {
    const info=fstatSync(fd);
    requireTrue(info.isFile() && info.nlink===1 && info.size<=8192);
    const buf=Buffer.alloc(8193);
    const read=readSync(fd,buf,0,buf.length,0);
    requireTrue(read===info.size && read===fstatSync(fd).size);
    const result=parseFormal(ticket.nonce,new TextDecoder('utf8',{fatal:true}).decode(buf.subarray(0,read)));
    const slot=path.join(root,'probe-info.json');
    const infoFile=lstatSync(slot,{throwIfNoEntry:false});
    if (infoFile) {
      requireTrue(infoFile.isFile() && infoFile.nlink===1 && infoFile.size<=1800);
      if (infoFile.size) {
        requireTrue(hash(path.join(root,'Read-ProbeStatus.ps1'))===hash(path.join(source,'scripts/windows/Read-ProbeStatus.ps1')));
        result.diagnostic=probeDiagnostic(ticket.nonce,result,readSlot(slot));
      }
    }
    result.diagnosticEligible=diagnosticEligible(result) && !result.diagnostic;
    return result;
  } finally {closeSync(fd);}
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {console.log(JSON.stringify(collect()));}
  catch {console.error('正式試験の受領を照合できません。');process.exitCode=2;}
}
