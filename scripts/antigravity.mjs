import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// 強度を含む CLI の ID を一つだけ渡す。別モデルへの自動切替は行わない。
const modelId = /^(?:(?:gemini-helium|gemini-4-neon)-(?:low|medium|high|xhigh)|(?:gemini-4-carbon|claude-(?:sonnet|opus)-5-5)-(?:low|medium|high))$/;
const settings = {
  useG1Credits: false,
  permissions: { deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] },
};
const schema = {
  type: 'object',
  properties: { code: { type: 'string' }, notes: { type: 'string' } },
  required: ['code', 'notes'],
};

// 相談とコード候補の両方に渡す。端末の個人規約や案件ファイルは読み込まない。
export const developmentGuidance =
  '目的と必須条件を優先し、提案と区別する。正常例と反例で判断し、未確認点は明示する。' +
  '相談は助言のみ。本人の停止は本人の明示再開まで維持し、古い連絡で再開しない。' +
  '修正の反復、保証の追加、実装・テストの重複や必要な構造改善の見送りでは、' +
  '期待値を含む関連修正を止め、理由と代案を統括に返す。承認内の設計再開は統括が判断する。';

export function implementationRequest(model, task) {
  if (typeof model !== 'string' || !modelId.test(model) || typeof task !== 'string' || !task.trim())
    throw new Error('invalid request');
  const content = developmentGuidance + '\nツール操作・ファイル変更はせず、指定された実装候補を一つ返してください。' +
    'code は囲いなしの全コード、notes は前提と未検証点。停止・再評価時や実装できない場合は code は空文字、理由と代案は notes に書く。\n' + task;
  return {
    args: ['--no-server', '--mode', 'plan', '--model', model, '--settings', JSON.stringify(settings),
      '--print-timeout', '180s', '--json-schema', JSON.stringify(schema),
      '--input-format', 'stream-json', '--output-format', 'stream-json'],
    input: JSON.stringify({ event: 'user', message: { content } }) + '\n',
  };
}

// 通常の候補と停止報告は同じ実行記録で照合する。本文の妥当性と対象版は親が確認する。
export function implementationResult(model, output) {
  const events = output.trim().split('\n').map(line => JSON.parse(line));
  const first = events.shift();
  const last = events.pop();
  const id = first.conversation_id;
  const result = last?.result;
  if (first.event !== 'init' || first.init?.model !== model || first.init.permission_mode !== 'request-review' ||
      typeof id !== 'string' || !id.trim() || last?.event !== 'result' || result?.conversation_id !== id ||
      result.status !== 'SUCCESS') throw new Error('unconfirmed run');
  for (const { event, step_update: step } of events) {
    if (event !== 'step_update' || step?.conversation_id !== id ||
        !['user_input', 'agent_response', 'checkpoint', 'finish'].includes(step.step_type)) throw new Error('unexpected step');
  }
  const { code, notes } = result.structured_output ?? {};
  if (typeof code !== 'string' || typeof notes !== 'string') throw new Error('missing implementation');
  const count = result.usage?.total_tokens;
  const info = { model, conversationId: id, notes,
    totalTokens: Number.isSafeInteger(count) && count >= 0 ? count : null };
  if (code === '' && notes.trim()) return { kind: 'stopped', ...info };
  if (!code.trim()) throw new Error('missing implementation');
  return { kind: 'candidate', ...info, code };
}

// 既存の呼び出しは実装候補だけを受け取る。
export function implementationCandidate(model, output) {
  const { kind, ...candidate } = implementationResult(model, output);
  if (kind !== 'candidate') throw new Error('missing implementation');
  return candidate;
}

async function run() {
  const [model, ...extra] = process.argv.slice(2);
  const reportStop = extra.length === 1 && extra[0] === '--report-stop';
  const receive = reportStop ? implementationResult : implementationCandidate;
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !local || !isAbsolute(local) ||
      (extra.length && !reportStop) || readdirSync('.').length)
    throw new Error('invalid environment');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 128 * 1024) throw new Error('input too large');
    chunks.push(chunk);
  }
  const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const { args, input } = implementationRequest(model, decode(Buffer.concat(chunks)));
  const child = spawnSync(join(local, 'agy', 'bin', 'agy.exe'), args,
    { input, stdio: 'pipe', windowsHide: true, timeout: 210_000, maxBuffer: 8 * 1024 * 1024 });
  if (child.error || child.status !== 0 || child.stderr.length) throw new Error('unconfirmed CLI execution');
  process.stdout.write(JSON.stringify(receive(model, decode(child.stdout))) + '\n');
}

if (import.meta.main) {
  run().catch(() => {
    // CLI の診断・依頼・途中応答には共有できない情報が含まれ得る。
    process.stderr.write('No implementation candidate. See docs/gemini.md.\n');
    process.exitCode = 1;
  });
}
