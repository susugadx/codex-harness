import { archiveCommand } from './lib/agent-archive.mjs';
import { spaceRoot } from './lib/space-book.mjs';

async function run() {
  const [command, directory] = process.argv.slice(2);
  if (process.argv.length !== 4) return { status: 'hold', reason: 'invalid-arguments' };
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 ** 2) return { status: 'hold', reason: 'input-limit' };
    chunks.push(chunk);
  }
  const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const input: unknown = JSON.parse(json);
  return archiveCommand(spaceRoot(), directory, command, input);
}

const result = await run().catch(() => ({ status: 'hold', reason: 'invalid-input' }));
console.log(JSON.stringify(result));
if (result.status === 'hold' || ('verified' in result && result.verified === false)) process.exitCode = 2;
