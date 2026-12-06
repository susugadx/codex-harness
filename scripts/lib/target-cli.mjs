import { targetIdentity } from './target.mjs';
try {
  const scope = process.argv.slice(2);
  console.log(targetIdentity(process.cwd(),scope).targetId);
} catch { process.exitCode = 2; }
