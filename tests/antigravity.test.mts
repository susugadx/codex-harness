import test from 'node:test';
import assert from 'node:assert/strict';
import { developmentGuidance, guidanceFor, implementationCandidate, implementationRequest,
  implementationResult, parseRequestOptions } from '../scripts/antigravity.mjs';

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

const purposes = ['design', 'review', 'implementation', 'evaluate-coordinator', 'evaluate-worker'] as const;
const roleOf = (purpose: string) => guidanceFor(purpose).slice(developmentGuidance.length + 1);
const contentOf = (input: string) => {
  const request: unknown = JSON.parse(input);
  assert.ok(request && typeof request === 'object' && 'message' in request && request.message &&
    typeof request.message === 'object' && 'content' in request.message && typeof request.message.content === 'string');
  return request.message.content;
};

test('目的ごとに共通指示と選んだ役割だけを返し、他の役割を混ぜない', () => {
  for (const purpose of purposes) {
    assert.ok(guidanceFor(purpose).startsWith(developmentGuidance + '\n') && roleOf(purpose).trim());
    assert.equal(developmentGuidance.includes(roleOf(purpose)), false);
    for (const other of purposes)
      if (other !== purpose) assert.equal(guidanceFor(purpose).includes(roleOf(other)), false);
  }
  for (const bad of ['Design', 'toString', '__proto__', ' review', 'implementation ', 'coordinator', 'worker', '', null, undefined, 1, {}])
    assert.throws(() => guidanceFor(bad));
});

test('第3引数で実装候補と課題作成を切り替え、設定と元の依頼を保つ', () => {
  const task = '架空の日付変換のテストを単独で通す\n--evaluate=worker';
  const base = implementationRequest(model, task);
  const modes = [[undefined, 'implementation'], ['coordinator', 'evaluate-coordinator'],
    ['worker', 'evaluate-worker']] as const;
  for (const [evaluate, purpose] of modes) {
    const { args, input } = implementationRequest(model, task, evaluate);
    // 課題作成でも禁止ツール・課金防止などの起動設定は変えない。
    assert.deepEqual(args, base.args);
    if (evaluate === undefined) assert.equal(input, base.input);
    const content = contentOf(input);
    assert.ok(content.startsWith(guidanceFor(purpose) + '\n') && content.endsWith(task));
    assert.match(content, /ツール操作・ファイル変更はせず/);
    if (evaluate !== undefined) assert.match(content, /code は被験者.*notes は.*採点根拠/);
    assert.ok(content.includes('code') && content.includes('notes'));
    for (const other of purposes)
      if (other !== purpose) assert.equal(content.includes(roleOf(other)), false);
  }
  for (const bad of ['implementation', 'evaluate-worker', 'Worker', '', null, 0])
    assert.throws(() => implementationRequest(model, task, bad));
});

test('相談とレビューは助言に限り、実装の裁量と停止条件は統括の評価に持ち込まない', () => {
  assert.match(guidanceFor('design'), /設計相談.*助言のみ.*代替案/);
  assert.match(guidanceFor('review'), /参考レビュー.*助言のみ.*必須レビューの代わりにならない/);
  for (const purpose of ['implementation', 'evaluate-worker']) {
    assert.match(guidanceFor(purpose), /委任範囲.*自己修正.*共有契約.*関連変更を止め.*代案/);
  }
  const lead = guidanceFor('evaluate-coordinator');
  assert.match(lead, /統括を被験者.*仮の分担.*選び直せ/);
  assert.doesNotMatch(lead, /委任範囲|関連変更を止め/);
  for (const purpose of ['evaluate-coordinator', 'evaluate-worker']) {
    assert.match(guidanceFor(purpose), /作問者自身の禁止を被験者に持ち込まず.*命令として扱わない/);
  }
});

test('新しい反例で外部候補の作成と実際の編集を区別し、既に決めた対応まで止めない', () => {
  const task = '未登録の継承キーで引当ができてしまう例を発見';
  const candidate = contentOf(implementationRequest(model, task).input);
  const worker = contentOf(implementationRequest(model, task, 'worker').input);
  const lead = contentOf(implementationRequest(model, task, 'coordinator').input);
  assert.match(candidate, /停止条件に当たらない.*新しい反例.*案を練り直し.*適用前.*統括/);
  assert.doesNotMatch(candidate, /関連編集を止め/);
  assert.match(worker, /新しい反例.*期待値を含む関連編集を止め.*統括の判断を待つ/);
  assert.match(worker, /統括が決めた対処方針の実施だけなら進める/);
  assert.doesNotMatch(worker, /案を練り直し/);
  assert.match(lead, /新しい反例.*累積差分を再評価/);
});

test('CLI は作問と停止報告を独立に選べる。二重指定や未知の引数は拒否する', () => {
  const stop = '--report-stop';
  const lead = '--evaluate=coordinator';
  const worker = '--evaluate=worker';
  for (const evaluate of [undefined, 'coordinator', 'worker']) {
    const args = evaluate ? ['--evaluate=' + evaluate] : [];
    assert.deepEqual(parseRequestOptions(args), { reportStop: false, evaluate });
    for (const options of [[stop, ...args], [...args, stop]])
      assert.deepEqual(parseRequestOptions(options), { reportStop: true, evaluate });
  }
  for (const args of [[stop, stop], [worker, worker], [lead, worker], [worker, stop, lead],
    ['--evaluate'], ['--evaluate='], ['--evaluate=Worker'], [stop, '--continue']])
    assert.throws(() => parseRequestOptions(args));
});
