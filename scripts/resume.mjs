import { resume } from './lib/resume.mjs';

try {
  const [, , command, directory, root] = process.argv;
  if (process.argv.length !== 5) throw new Error();
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) throw new Error();
    chunks.push(chunk);
  }
  const request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  const result = resume(command, directory, root, request);
  console.log(JSON.stringify(result));
} catch (error) {
  console.log(JSON.stringify({ claimed: false, reason: error.code === 'EEXIST' ? 'busy-or-pending' : 'unverified' }));
  process.exitCode = 1;
}
