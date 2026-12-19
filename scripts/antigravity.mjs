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

export function implementationRequest(model, task) {
  if (typeof model !== 'string' || !modelId.test(model) || typeof task !== 'string' || !task.trim())
    throw new Error('invalid request');
  const content = 'ツール操作・ファイル変更はせず、指定された実装を一つ返してください。' +
    'code は囲いなしの全コード、notes は前提と未検証点。実装できなければ code は空文字。\n' + task;
  return {
    args: ['--no-server', '--mode', 'plan', '--model', model, '--settings', JSON.stringify(settings),
      '--print-timeout', '180s', '--json-schema', JSON.stringify(schema),
      '--input-format', 'stream-json', '--output-format', 'stream-json'],
    input: JSON.stringify({ event: 'user', message: { content } }) + '\n',
  };
}

// 出力をコード候補として取り出すだけ。本文の妥当性と対象版は親が確認する。
export function implementationCandidate(model, output) {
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
  if (typeof code !== 'string' || !code.trim() || typeof notes !== 'string') throw new Error('missing implementation');
  const count = result.usage?.total_tokens;
  return { model, conversationId: id, code, notes,
    totalTokens: Number.isSafeInteger(count) && count >= 0 ? count : null };
}

async function run() {
  const [model, ...extra] = process.argv.slice(2);
  const local = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !local || !isAbsolute(local) || extra.length || readdirSync('.').length)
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
  process.stdout.write(JSON.stringify(implementationCandidate(model, decode(child.stdout))) + '\n');
}

if (import.meta.main) {
  run().catch(() => {
    // CLI の診断・依頼・途中応答には共有できない情報が含まれ得る。
    process.stderr.write('No implementation candidate. See docs/gemini.md.\n');
    process.exitCode = 1;
  });
}
