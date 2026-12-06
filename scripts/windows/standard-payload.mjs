import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { physical, source, treeHash, trustedPaths } from '../lib/lab.mjs';
import { relativeName } from '../lib/target.mjs';

// 配布 manifest の原本と、B/C が実際に読む試験器・架空案件だけを持ち込む。
const extra = ['scripts/windows/Inspect-StandardUser.ps1','scripts/windows/check-isolation.mjs','licenses/cloudflare-skills.txt'];
export const payloadPaths=Object.freeze([...trustedPaths,...extra]);
const runtime = /^(?:scripts\/lib\/[a-z0-9-]+\.mjs|scripts\/Invoke-HarnessCheck\.ps1|schemas\/role-result\.json|evals\/permissions\.json|evals\/cases\/(?:[a-z-]+\.mjs|README\.md|requests\.json|rubrics\.json)|evals\/fixtures\/(?:daily-report|overlays\/E[1-5]|verified\/E[1-5])\/(?:[a-z-]+\/)*(?:[a-zA-Z0-9.-]+\.(?:mjs|md|patch)|(?:package|checks)\.json))$/u;
export function inventory(root) {
  const manifest = JSON.parse(readFileSync(physical(path.join(root,'distribution/manifest.json')),'utf8'));
  const approved = new Set(manifest.artifacts.flatMap(a => a.files.map(f=>relativeName(a.sourceRoot+'/'+f))));
  const files = [];
  function visit(name) {
    relativeName(name);
    const absolute = path.join(root,name);
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) throw new Error('linked input');
    if (stat.isDirectory()) {
      for (const entry of readdirSync(absolute).sort()) visit(name+'/'+entry);
      return;
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2*1024*1024 ||
        !(approved.has(name) || runtime.test(name) || extra.includes(name))) throw new Error('unapproved input');
    files.push(name);
  }
  for (const name of payloadPaths) visit(name);
  if (![...approved].every(name=>files.includes(name))) throw new Error('distribution source missing');
  return files;
}
export function packageTrial(root, destination) {
  const files = inventory(root);
  const release = treeHash(root,trustedPaths);
  const digest = treeHash(root,payloadPaths);
  if (destination) {
    if (existsSync(destination)) throw new Error('existing destination');
    physical(path.dirname(destination));
    mkdirSync(destination);
    for (const name of files) {
      const output = path.join(destination,name);
      mkdirSync(path.dirname(output),{recursive:true});
      copyFileSync(physical(path.join(root,name)),output,constants.COPYFILE_EXCL);
    }
    if (treeHash(destination,payloadPaths) !== digest) throw new Error('payload changed');
  }
  return {files:files.length,release,digest};
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!['Plan','Stage','StageMxc','Rehearse'].includes(mode) || process.argv.length !== 3) throw new Error('invalid packaging mode');
  const target = mode === 'Stage' ? path.join('C:\\ProgramData\\CodexHarnessLab','source') :
    mode === 'StageMxc' ? path.join('C:\\ProgramData\\CodexHarnessLab','mxc','source') :
    mode === 'Rehearse' ? path.join(source,'local','windows-standard-preview') : undefined;
  if (target && process.platform !== 'win32') throw new Error('Windows only');
  console.log(JSON.stringify(packageTrial(source,target)));
}
