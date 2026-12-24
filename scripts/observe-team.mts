import { observeTeam } from './lib/team-observation.mjs';
import { observeWorkRecords } from './lib/work-observation.mjs';

const limit = 2 * 1024 * 1024;
try {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new Error();
    bytes += chunk.length;
    if (bytes > limit) throw new Error('input exceeds limit');
    chunks.push(chunk);
  }
  const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--from-work')) throw new Error('unknown option');
  if (!args.length && input !== null && typeof input === 'object' && 'jobs' in input && input.jobs !== undefined)
    throw new Error('work input requires --from-work');
  const report = args.length ? observeWorkRecords(input) : observeTeam(input);
  process.stdout.write(JSON.stringify(report) + '\n');
} catch {
  // 入力の文字列・エラー詳細には端末や会話の情報が含まれ得る。
  process.stderr.write('Invalid team observation input. See docs/team-observation.md.\n');
  process.exitCode = 2;
}
