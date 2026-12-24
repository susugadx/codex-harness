import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderPatrol } from '../scripts/lib/patrol.mts';

const key = { project: 'P', workId: 'W7', revision: 'R2', id: 'A' };
const done = { ...key, state: 'completed' };
const stop = { ...key, state: 'stop', order: 3 };
const release = { ...key, state: 'userReleased', order: 4 };
const hold = { ...stop, state: 'hold' };
const resolved = { ...release, state: 'resolved' };
const complete = (...items: unknown[]) => ({ status: 'complete', items });
const empty = { updatedAt: '4月1日 10時 JST', previous: [], orca: complete(), github: complete(), work: complete() };

test('情報源ごとに正常な空、部分取得、失敗、未取得を区別する', () => {
  const failed = { status: 'failed', items: [] };
  const html = renderPatrol({ ...empty, github: failed, work: undefined });
  assert.match(html, /Orca 取得成功0件 ／ GitHub 取得失敗 ／ 仕事記録 未取得/);
  assert.match(html, /統括が不足分を再取得/);
  const partial = renderPatrol({ ...empty, orca: { status: 'partial', items: [done, done] } });
  assert.match(partial, /Orca 部分取得（確認分1件）/);
  assert.match(partial, /担当終了/);
  assert.doesNotMatch(renderPatrol(empty), /不足分を再取得/);
});

test('重複する報告をまとめ、担当終了・受入・統合・配布を相互に補わない', () => {
  const html = renderPatrol({ ...empty, orca: complete(done, done), work: complete(done) });
  assert.equal(html.match(/<article>/g)?.length, 1);
  assert.match(html, /Orca 取得成功1件/);
  assert.match(html, /出典　Orca（担当終了）、仕事記録（担当終了）/);
  assert.match(html, /担当終了/);
  assert.match(html, /統括の受入記録<\/dt><dd>未確認/);
  assert.match(html, /統合 未確認\n配布 未確認/);
  const accepted = renderPatrol({ ...empty, work: complete({ ...key, state: 'accepted' }) });
  assert.match(accepted, /統括受入済み/);
  assert.match(accepted, /統合 未確認\n配布 未確認/);
  const merged = renderPatrol({ ...empty, github: complete({ ...key, state: 'merged' }) });
  assert.match(merged, /統合 済み\n配布 未確認/);
  assert.doesNotMatch(merged, /統括受入済み/);
  assert.match(renderPatrol({ ...empty, work: complete({ ...key, state: 'deployed' }) }), /統合 未確認\n配布 済み/);
});

test('同じ項目の報告を出典別に示し、Orca と GitHub の状態差を統括に返す', () => {
  const paused = { ...key, state: 'hold' };
  const input = { ...empty, orca: complete(done), github: complete(paused) };
  const different = renderPatrol(input);
  assert.match(different, /出典　Orca（担当終了）、GitHub（保留）/);
  assert.match(different, /統括が保留の根拠と解消条件を照合\n統括が Orca と GitHub の報告の差を照合/);
  const stopped = renderPatrol({ ...input, previous: [stop] });
  assert.match(stopped, /本人の明示的な解除を統括が確認するまで停止\n統括が Orca と GitHub/);
  const same = renderPatrol({ ...empty, orca: complete(done, paused), github: complete(paused, done, done) });
  assert.doesNotMatch(same, /報告の差/);
  assert.match(renderPatrol({ ...input, github: complete(done, paused) }), /報告の差/);
  assert.doesNotMatch(renderPatrol({ ...input, github: complete({ ...paused, revision: 'R1' }) }), /報告の差/);
});

test('前回の停止は空・欠測・競合・古い解除や対象違いで消えない', () => {
  const previous = [stop];
  const current = { ...empty, previous, work: complete(release) };
  for (const change of [
    { work: complete() }, { work: complete(done) }, { github: undefined },
    { orca: { status: 'failed', items: [] } }, { work: { status: 'partial', items: [release] } },
    { orca: complete({ ...key, state: 'stop' }) }, { previous: [stop, { ...stop, order: 2 }] },
    { work: complete(release, { ...release, order: 5 }) }, { work: complete(resolved) },
    ...[{ order: 2 }, { order: 3 }, { revision: 'R1' }, { project: 'Q' }, { workId: 'W2' }, { id: 'B' }]
      .map(delta => ({ work: complete({ ...release, ...delta }) })),
  ]) {
    const html = renderPatrol({ ...current, ...change });
    assert.match(html, /本人の明示的な解除を統括が確認するまで停止/);
    assert.doesNotMatch(html, /本人停止の解消を記録/);
  }
  const late = renderPatrol({ ...empty, work: complete(release) });
  assert.match(late, /解除対象が前回の保留と未照合/);
  assert.doesNotMatch(late, /本人停止/);
});

test('本人解除と他の保留は独立。重複・順序によらず同じ仕事の残件を優先する', () => {
  const current = { ...empty, previous: [stop, hold, stop] };
  const pending = renderPatrol({ ...current, work: complete(release, release, { ...done, id: 'B' }) });
  assert.match(pending, /本人停止の解消を記録\n保留（前回から継続/);
  assert.equal(pending.match(/統括が保留の根拠と解消条件を照合/g)?.length, 2);
  const cleared = renderPatrol({ ...current, work: complete(release, resolved) });
  assert.match(cleared, /本人停止の解消を記録\n保留の解消を記録/);
  assert.match(cleared, /統括が最新の指示・原本と次の操作を照合/);
  assert.equal(cleared, renderPatrol({ ...current, work: complete(resolved, release, resolved) }));
});

test('入力契約にない状態・解除元・識別子・項目や不正な順序を拒否する', () => {
  for (const change of [
    { previous: undefined }, { previous: [done] }, { updatedAt: ' ' }, { updatedAt: '\u202e' },
    { orca: null }, { github: { status: 'failed', items: [done] } }, { github: complete(release) },
    { extra: 'private' }, { work: { ...complete(), raw: 'private' } }, { work: complete(null) },
    ...[{ state: 'unknown' }, { id: '' }, { workId: null }, { raw: 'private' }, { order: 0 },
      { order: 2.5 }, { order: undefined }, { order: Number.MAX_SAFE_INTEGER + 1 }]
      .map(delta => ({ work: complete({ ...release, ...delta }) })),
  ]) assert.throws(() => renderPatrol({ ...empty, ...change }));
});

test('CLI は UTF-8 で 2 MiB までの入力を静的 HTML にし、不正時は本文を出さない', () => {
  const cli = fileURLToPath(new URL('../scripts/patrol-dashboard.mjs', import.meta.url));
  function run(input: string | Buffer, ...args: string[]) {
    const result = spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  }
  const input = JSON.stringify({ ...empty, updatedAt: '<script>非公開</script>', previous: [hold] });
  const limit = input + ' '.repeat(2 ** 21 - Buffer.byteLength(input));
  const result = run(limit);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /&lt;script&gt;非公開&lt;\/script&gt;/);
  assert.match(result.stdout, /前回から継続/);
  assert.doesNotMatch(result.stdout, /<script|http-equiv="refresh"/);
  for (const invalid of [run(limit + ' '), run(Buffer.from([0xff])), run('private'), run(input, 'private')]) {
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, '');
    assert.equal(invalid.stderr, '巡回の入力を確認してください。docs/continuous-improvement.md を参照してください。\n');
  }
});
