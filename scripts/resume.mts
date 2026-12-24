import { resume } from './lib/resume.mjs';

try {
  const [, , command, directory, root] = process.argv;
  if (process.argv.length !== 5) throw new Error();
  const chunks: Uint8Array[] = [];
  const input: AsyncIterable<unknown> = process.stdin;
  let size = 0;
  for await (const chunk of input) {
    if (!(chunk instanceof Uint8Array)) throw new Error();
    size += chunk.length;
    if (size > 8192) throw new Error();
    chunks.push(chunk);
  }
  const request: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  const result = resume(command, directory, root, request);
  console.log(JSON.stringify(result));
} catch (error) {
  const busy = error !== null && typeof error === 'object' && 'code' in error && error.code === 'EEXIST';
  console.log(JSON.stringify({ claimed: false, reason: busy ? 'busy-or-pending' : 'unverified' }));
  process.exitCode = 1;
}
