import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/render-dashboard.mjs', import.meta.url));
const item = {
  id: 'A', title: '帳票', owner: '印刷担当', revision: '第2版・試行3',
  stage: '担当終了', next: '統括が原本を照合', source: '検査記録3',
};
const project = { title: '印刷改善', updatedAt: '4月1日 10時 JST', items: [item] };

function run(input: string | Buffer, ...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function render(data: unknown) {
  const result = run(JSON.stringify(data));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout;
}

test('同じ対象の旧版、再検査、担当終了を独立して表示し、受入や利用量を補わない', () => {
  const old = {
    ...item, revision: '第1版', source: '記録1', next: '残件なし', acceptance: '統括が第1版を受入済み',
    review: '2回目で検証済み', decision: '見切れのため顧問の案を統括が採用', usage: '小計12、初回は欠測',
  };
  const current = { ...item, stage: '再検査中', review: '第1版は完了', usage: ' ', acceptance: '' };
  const html = render({ ...project, items: [old, current, item] });
  assert.ok(html.includes(project.updatedAt));
  const cards = html.match(/<article>.*?<\/article>/gs);
  assert.ok(cards);
  assert.equal(cards.length, 3);
  for (const [index, record] of [old, current, item].entries()) {
    for (const value of Object.values(record)) assert.ok(cards[index].includes(value));
  }
  for (const card of cards.slice(1)) {
    assert.doesNotMatch(card, /受入済み|小計12/);
    assert.match(card, /統括の受入記録<\/dt><dd>未確認/);
    assert.match(card, /利用量・欠測<\/dt><dd>未確認/);
  }
  assert.equal(cards[2].match(/<dd>未確認/g)?.length, 4);
  assert.match(render({ ...project, items: [] }), /進捗は未確認/);
});

test('すべての表示値をテキストに限定し、単体で読める静的 HTML を返す', () => {
  const value = '</title><img src="x">&';
  const fields = { ...item, review: '', usage: '', acceptance: '', decision: '' };
  const record = Object.fromEntries(Object.keys(fields).map(key => [key, value]));
  const html = render({ title: value, updatedAt: value, items: [record] });
  assert.match(html, /^<!doctype html>.*<html lang="ja">.*<\/html>\s*$/s);
  assert.match(html, /width=device-width/);
  assert.match(html, /@media \(max-width:/);
  assert.doesNotMatch(html, /<(img|script|link|iframe|a)\b|url\(|@import/i);
  assert.equal(html.match(/&lt;\/title&gt;&lt;img src="x"&gt;&amp;/g)?.length, Object.keys(fields).length + 3);
});

test('UTF-8 の上限ちょうどまでの入力は受け入れる', () => {
  const data = JSON.stringify(project);
  const result = run(data + ' '.repeat(2 ** 21 - Buffer.byteLength(data)));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /印刷改善/);
});

test('不正な JSON・型・文字・サイズやパス引数は入力を転載せず拒否する', () => {
  const invalid = [
    'invalid-data', Buffer.from([0xff]), ' '.repeat(2 ** 21) + JSON.stringify(project),
    JSON.stringify({ ...project, items: {} }), JSON.stringify({ ...project, extra: 'invalid-data' }),
    ...[{ stage: null }, { source: undefined }, { acceptance: true }, { usage: 0 },
      { review: '\u202e' }, { unexpected: 'invalid-data' }].map(change =>
      JSON.stringify({ ...project, items: [item, { ...item, ...change }] })),
  ];
  for (const result of [...invalid.map(input => run(input)), run(JSON.stringify(project), 'input.json')]) {
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '表示用の入力を確認してください。README.md を参照してください。\n');
  }
});
