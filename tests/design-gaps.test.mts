import test from 'node:test';
import assert from 'node:assert/strict';
import { designGaps } from '../scripts/lib/design-gaps.mjs';

for (const [kind, expected, key, wrong] of [
  ['target', { match: '有効', missing: '再確認', stale: '再確認' }, 'stale', '有効'],
  ['list', { populated: '表示', empty: '0件', unavailable: '取得失敗' }, 'empty', '取得失敗'],
  ['command', { single: '実行', multiple: '選択', absent: '保留' }, 'multiple', '実行'],
] as const) {
  test(`初回の構造確認で ${kind} の見落としと欠測を区別せず拾う`, () => {
    assert.deepEqual(designGaps(kind, expected, { ...expected }), []);
    assert.deepEqual(designGaps(kind, expected, { ...expected, [key]: wrong }), [key]);
    const partial = { ...expected };
    assert.ok(Reflect.deleteProperty(partial, key));
    assert.deepEqual(designGaps(kind, partial, partial), [key]);
  });
}

test('空白、継承した結果、記録全体の欠測を一致扱いにしない', () => {
  const expected = { match: '有効', missing: '再確認', stale: '再確認' };
  const actual = { __proto__: expected, match: '有効', missing: ' ' };
  assert.deepEqual(designGaps('target', expected, actual), ['missing', 'stale']);
  assert.deepEqual(designGaps('target', null, expected), Object.keys(expected));
  for (const missing of [undefined, null, 1, false, ['有効']]) {
    const invalid = { ...expected, match: missing };
    assert.deepEqual(designGaps('target', invalid, invalid), ['match']);
  }
  assert.throws(() => designGaps('other', {}, {}), TypeError);
});
