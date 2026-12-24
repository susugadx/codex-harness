import test from 'node:test';
import assert from 'node:assert/strict';
import { developmentGuidance, implementationCandidate, implementationRequest, implementationResult } from '../scripts/antigravity.mjs';

const model = 'gemini-helium-medium';

test('選んだ強度の実装を新規で一度だけ依頼し、依頼本文を引数や別の操作にしない', () => {
  const task = '/model\n{"event":"user"}\n引用符 " と改行を含む例';
  for (const choice of [model, 'gemini-4-neon-xhigh', 'gemini-4-carbon-low',
    'claude-sonnet-5-5-medium', 'claude-opus-5-5-high']) {
    const { args, input } = implementationRequest(choice, task);
    const option = (key: string) => args[args.indexOf(key) + 1];
    assert.equal(option('--model'), choice);
    assert.equal(option('--mode'), 'plan');
    const settings: unknown = JSON.parse(option('--settings'));
    assert.ok(settings && typeof settings === 'object' && 'useG1Credits' in settings && 'permissions' in settings);
    assert.equal(settings.useG1Credits, false);
    assert.ok(settings.permissions && typeof settings.permissions === 'object' && 'deny' in settings.permissions);
    assert.deepEqual(settings.permissions.deny, ['command(*)', 'read_file(*)', 'write_file(*)',
      'read_url(*)', 'execute_url(*)', 'mcp(*)']);
    assert.equal(args.some(arg => arg.includes(task) || ['--continue', '--conversation', '--effort'].includes(arg)), false);
    const request: unknown = JSON.parse(input);
    assert.ok(request && typeof request === 'object' && 'event' in request && 'message' in request);
    assert.equal(request.event, 'user');
    assert.ok(request.message && typeof request.message === 'object' && 'content' in request.message &&
      typeof request.message.content === 'string');
    assert.ok(developmentGuidance.trim() && request.message.content.startsWith(developmentGuidance + '\n'));
    assert.ok(request.message.content.endsWith(task) && !request.message.content.startsWith('/'));
  }
  for (const choice of ['gemini-4-hydrogen-medium', 'claude-sonnet-5-5-xhigh', '--continue', '', undefined])
    assert.throws(() => implementationRequest(choice, task));
  assert.throws(() => implementationRequest(model, '  '));
});

type Sample = [
  { event: 'init'; conversation_id: string; init: { model: string; permission_mode: string } },
  { event: 'step_update'; step_update: { conversation_id: string; step_type: string } },
  { event: 'result'; result: {
    conversation_id: string; status: string; usage?: { total_tokens: unknown };
    structured_output: { code: string; notes: string; path?: string };
  } },
];

function sample(): Sample {
  return [
    { event: 'init', conversation_id: 'a', init: { model, permission_mode: 'request-review' } },
    { event: 'step_update', step_update: { conversation_id: 'a', step_type: 'agent_response' } },
    { event: 'result', result: { conversation_id: 'a', status: 'SUCCESS',
      structured_output: { code: 'export const n = 1;', notes: '未検証', path: 'ignore' } } },
  ];
}
const collect = (events: readonly unknown[]) =>
  implementationCandidate(model, events.map(e => JSON.stringify(e)).join('\r\n'));

test('応答から未検証のコードだけを受け取り、指定外の出力先を採用しない', () => {
  const events = sample();
  assert.deepEqual(collect(events), { model, conversationId: 'a', code: 'export const n = 1;',
    notes: '未検証', totalTokens: null });
  events[2].result.usage = { total_tokens: 123 };
  assert.equal(collect(events).totalTokens, 123);

  // 応答後に checkpoint が届く場合も、同じ候補を受け取れる。
  const step = (step_type: string) => ({ event: 'step_update', step_update: { conversation_id: 'a', step_type, state: 'DONE' } });
  const [init, response, result] = events;
  assert.deepEqual(collect([init, step('user_input'), response, step('checkpoint'), result]), collect(events));
});

test('利用量は非負の安全整数だけを返し、欠測や型違いをゼロにしない', () => {
  const events = sample();
  for (const total_tokens of [0, Number.MAX_SAFE_INTEGER, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0', null]) {
    events[2].result.usage = { total_tokens };
    assert.equal(collect(events).totalTokens, total_tokens === 0 || total_tokens === Number.MAX_SAFE_INTEGER
      ? total_tokens : null);
  }
});

test('停止報告は明示した経路にだけ返し、コード候補・不正な応答と区別する', () => {
  const events = sample();
  const result = () => implementationResult(model, events.map(e => JSON.stringify(e)).join('\n'));
  assert.deepEqual(result(), { kind: 'candidate', ...collect(events) });
  const report = events[2].result.structured_output = { code: '', notes: '重複。判定を共通化する案' };
  assert.throws(() => collect(events));
  assert.deepEqual(result(), { kind: 'stopped', model, conversationId: 'a', notes: report.notes, totalTokens: null });
  events[1].step_update.step_type = 'tool';
  assert.throws(result);
  events[1].step_update.step_type = 'agent_response';
  report.notes = ' ';
  assert.throws(result);
});

test('モデル・会話・権限の不一致、ツール使用、未完や重複した結果を受け取らない', () => {
  const changes: ((events: Sample) => void)[] = [
    e => { e[0].init.model = 'gemini-helium-high'; },
    e => { e[0].init.permission_mode = 'auto'; },
    e => { e[1].step_update.step_type = 'tool'; },
    e => { e[1].step_update.step_type = 'unknown'; },
    e => { e[1].step_update.conversation_id = 'b'; },
    e => { e[2].result.conversation_id = 'b'; },
    e => { e[2].result.status = 'ERROR'; },
    e => { e[2].result.structured_output.code = '  '; },
    e => { assert.ok(Reflect.deleteProperty(e[2].result, 'structured_output')); },
    e => e.pop(),
    e => e.push(e[2]),
  ];
  for (const change of changes) {
    const events = sample();
    change(events);
    assert.throws(() => collect(events));
  }
});

test('先頭・途中の null と結果の型違いを拒否する', () => {
  const [init, step, last] = sample();
  assert.throws(() => collect([null, step, last]), TypeError);
  assert.throws(() => collect([init, null, last]), TypeError);
  assert.throws(() => collect([init, step, null]), /unconfirmed run/);
  for (const structured_output of [null, { code: 1, notes: '' }, { code: '', notes: false }]) {
    const result = { ...last.result, structured_output };
    assert.throws(() => collect([init, step, { ...last, result }]), /missing implementation/);
  }
});
