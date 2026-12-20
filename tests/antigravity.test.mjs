import test from 'node:test';
import assert from 'node:assert/strict';
import { developmentGuidance, implementationCandidate, implementationRequest, implementationResult } from '../scripts/antigravity.mjs';

const model = 'gemini-helium-medium';

test('選んだ強度の実装を新規で一度だけ依頼し、依頼本文を引数や別の操作にしない', () => {
  const task = '/model\n{"event":"user"}\n引用符 " と改行を含む例';
  for (const choice of [model, 'gemini-4-neon-xhigh', 'gemini-4-carbon-low',
    'claude-sonnet-5-5-medium', 'claude-opus-5-5-high']) {
    const { args, input } = implementationRequest(choice, task);
    const option = key => args[args.indexOf(key) + 1];
    assert.equal(option('--model'), choice);
    assert.equal(option('--mode'), 'plan');
    const settings = JSON.parse(option('--settings'));
    assert.equal(settings.useG1Credits, false);
    assert.deepEqual(settings.permissions.deny, ['command(*)', 'read_file(*)', 'write_file(*)',
      'read_url(*)', 'execute_url(*)', 'mcp(*)']);
    assert.equal(args.some(arg => arg.includes(task) || ['--continue', '--conversation', '--effort'].includes(arg)), false);
    const request = JSON.parse(input);
    assert.equal(request.event, 'user');
    assert.ok(developmentGuidance.trim() && request.message.content.startsWith(developmentGuidance + '\n'));
    assert.ok(request.message.content.endsWith(task) && !request.message.content.startsWith('/'));
  }
  for (const choice of ['gemini-4-hydrogen-medium', 'claude-sonnet-5-5-xhigh', '--continue', '', undefined])
    assert.throws(() => implementationRequest(choice, task));
  assert.throws(() => implementationRequest(model, '  '));
});

function sample() {
  return [
    { event: 'init', conversation_id: 'a', init: { model, permission_mode: 'request-review' } },
    { event: 'step_update', step_update: { conversation_id: 'a', step_type: 'agent_response' } },
    { event: 'result', result: { conversation_id: 'a', status: 'SUCCESS',
      structured_output: { code: 'export const n = 1;', notes: '未検証', path: 'ignore' } } },
  ];
}
const collect = events => implementationCandidate(model, events.map(e => JSON.stringify(e)).join('\r\n'));

test('応答から未検証のコードだけを受け取り、指定外の出力先を採用しない', () => {
  const events = sample();
  assert.deepEqual(collect(events), { model, conversationId: 'a', code: 'export const n = 1;',
    notes: '未検証', totalTokens: null });
  events[2].result.usage = { total_tokens: 123 };
  assert.equal(collect(events).totalTokens, 123);

  // 応答後に checkpoint が届く場合も、同じ候補を受け取れる。
  const step = step_type => ({ event: 'step_update', step_update: { conversation_id: 'a', step_type, state: 'DONE' } });
  const [init, response, result] = events;
  assert.deepEqual(collect([init, step('user_input'), response, step('checkpoint'), result]), collect(events));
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
  for (const change of [
    e => { e[0].init.model = 'gemini-helium-high'; },
    e => { e[0].init.permission_mode = 'auto'; },
    e => { e[1].step_update.step_type = 'tool'; },
    e => { e[1].step_update.step_type = 'unknown'; },
    e => { e[1].step_update.conversation_id = 'b'; },
    e => { e[2].result.conversation_id = 'b'; },
    e => { e[2].result.status = 'ERROR'; },
    e => { e[2].result.structured_output.code = '  '; },
    e => { delete e[2].result.structured_output; },
    e => e.pop(),
    e => e.push(e[2]),
  ]) {
    const events = sample();
    change(events);
    assert.throws(() => collect(events));
  }
});
