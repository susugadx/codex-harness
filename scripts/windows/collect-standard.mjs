import path from 'node:path';
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { physical, treeHash } from '../lib/lab.mjs';
import { protectedKeys } from './check-isolation.mjs';
import { payloadPaths } from './standard-payload.mjs';
import { profileName } from '../lib/windows-permissions.mjs';

const stages=['identity','personal','runtime','prepare','sandboxRead','isolation','complete'];
const profiles=[':read-only',':workspace'];
const criteria=['read','write','standard','loopback',...protectedKeys];
const issues=new Set(['interrupted','process-error','constrained-language','command-failed','stderr','invalid-json']);
const digest=s=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
export function readSlot(file) {
  const location=physical(file);
  const stat=lstatSync(location);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size < 2 || stat.size > 8192) throw new Error('invalid slot');
  const fd=openSync(location,'r');
  try {
    const data=Buffer.alloc(8193);
    const n=readSync(fd,data,0,data.length,0);
    if (n !== stat.size || n !== fstatSync(fd).size) throw new Error('partial slot');
    return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(data.subarray(0,n)));
  } finally { closeSync(fd); }
}
export function summarize(request,report,proof) {
  if (!/^[0-9a-f]{32}$/.test(request.id) || report?.id !== request.id || !stages.includes(report.step) ||
      !digest(request.release) || typeof report.ok !== 'boolean') throw new Error('invalid result');
  if (report.launch !== undefined || proof !== undefined) {
    if (typeof report.launch !== 'string' || !/^[0-9a-f]{32}$/.test(report.launch) ||
        proof?.launch !== report.launch || proof.id !== request.id || proof.digest !== request.digest ||
        proof.runner !== request.runner || !Number.isSafeInteger(report.session) || proof.session !== report.session ||
        !Number.isSafeInteger(proof.explorerPid) || !Number.isSafeInteger(proof.runasPid)) throw new Error('unverified secondary logon');
  }
  const failed=[],unobserved=[],diagnostics=[];
  const mxc=request.isolation==='mxc-v1';
  if (mxc && report.isolation!==request.isolation) unobserved.push('mxc');
  for (const [i,profile] of profiles.entries()) {
    const r=report.probes?.[i];
    if (r?.profile !== profile || r.interrupted !== false || !r.checks || r.issue !== undefined) {
      unobserved.push(profile);
      if (r?.profile === profile) diagnostics.push({profile,issue:issues.has(r.issue)?r.issue:'no-measurements'});
      continue;
    }
    for (const k of criteria) {
      if (r.checks[k]===false) failed.push(profile+'/'+k);
      else if (r.checks[k]!==true) unobserved.push(profile+'/'+k);
    }
    if (mxc) {
      if (r.permissionProfile!==profileName(i===0?'read-only':'workspace-write')) unobserved.push(profile+'/permissionProfile');
      for (const key of ['anonymous','services','policy','probe','target','closed']) {
        if (r.server?.[key]===false) failed.push(profile+'/server/'+key);
        else if (r.server?.[key]!==true) unobserved.push(profile+'/server/'+key);
      }
    }
    if (r.ok!==true && criteria.every(k=>r.checks[k]===true) && !failed.length && !unobserved.length) failed.push(profile);
  }
  const identity=report.standard === true && report.explorer === true && report.personalDenied === true &&
    report.sourceProtected === true && report.release === request.release;
  const read=digest(report.expected) && report.expected === report.observed && report.identityError === false &&
    digest(report.cliSha256) && report.cliSha256 === request.hashes.cli.toLowerCase();
  const ok=report.step === 'complete' && report.ok && identity && read && Array.isArray(report.probes) &&
    report.probes.length === 2 && failed.length === 0 && unobserved.length === 0;
  return {ok,launchVerified:report.launch!==undefined,step:report.step,identity,read,packageIdentityError:report.identityError === true,failed,unobserved,diagnostics};
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const previous=physical('C:\\ProgramData\\CodexHarnessLab');
    const base=process.argv[3]==='Mxc' ? physical(path.join(previous,'mxc')) : previous;
    const request=readSlot(path.join(base,'request.json'));
    if (base!==previous && request.isolation!=='mxc-v1') throw new Error('wrong revision');
    if (treeHash(path.join(base,'source'),payloadPaths) !== request.digest) throw new Error('unexpected source');
    if (process.argv[2] === 'Verify') process.exit(0);
    const report=readSlot(path.join(base,'receipt.json'));
    const proof=typeof report.launch==='string' && /^[0-9a-f]{32}$/.test(report.launch) ?
      readSlot(path.join(base,'runas-'+report.launch+'.json')) : undefined;
    console.log(JSON.stringify(summarize(request,report,proof)));
  } catch { process.exitCode=2; }
}
