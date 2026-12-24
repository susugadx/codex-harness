import { renderPatrol } from './lib/patrol.mts';

try {
  if (process.argv.length !== 2) throw new Error();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new Error();
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  process.stdout.write(renderPatrol(input));
} catch {
  process.stderr.write('巡回の入力を確認してください。docs/continuous-improvement.md を参照してください。\n');
  process.exitCode = 2;
}
