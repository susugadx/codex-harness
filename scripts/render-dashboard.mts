import { renderDashboard } from './lib/dashboard.mjs';

async function readDashboard(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new Error();
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

try {
  if (process.argv.length !== 2) throw new Error();
  process.stdout.write(renderDashboard(await readDashboard()));
} catch {
  process.stderr.write('表示用の入力を確認してください。README.md を参照してください。\n');
  process.exitCode = 2;
}
