import { observeTeam } from './lib/team-observation.mjs';

const limit = 2 * 1024 * 1024;
try {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error('input exceeds limit');
    chunks.push(chunk);
  }
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  const report = observeTeam(input);
  process.stdout.write(JSON.stringify(report) + '\n');
} catch {
  // 入力の文字列・エラー詳細には端末や会話の情報が含まれ得る。
  process.stderr.write('Invalid team observation input. See docs/team-observation.md.\n');
  process.exitCode = 2;
}
