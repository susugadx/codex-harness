import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { reviewDirectory } from '../scripts/lib/review-directory.mjs';
import { newWork, updateLedger } from '../scripts/lib/work.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'review-directory-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'control'));
  return { root };
}

test('異なる認定と大文字小文字で同時に初期化しても同じ台帳を排他する', t => {
  const lab = fixture(t);
  const first = reviewDirectory(lab, 'run1', 'Daily');
  const second = reviewDirectory(lab, 'run2', 'DAILY');
  assert.equal(first, path.join(lab.root, 'control', '.reviews', 'daily'));
  assert.equal(first, second);
  updateLedger(first, () => {
    assert.equal(reviewDirectory(lab, 'run3', 'daily'), first);
    assert.throws(() => updateLedger(second, () => newWork('DAILY')), { code: 'EEXIST' });
    return newWork('Daily', { reviews: 1 });
  });
  assert.equal(updateLedger(reviewDirectory(lab, 'run4', 'daily'), work => work).budget.reviews, 1);
  assert.notEqual(reviewDirectory(lab, 'run1', 'other'), first);
});

test('旧版の単独台帳と未回収予約をそのまま引き継ぎ、履歴の分岐は拒否する', t => {
  const lab = fixture(t);
  const legacy = path.join(lab.root, 'control', 'old', 'work', 'Daily');
  mkdirSync(legacy, { recursive: true });
  const record = path.join(legacy, 'work.json');
  const original = JSON.stringify({ ...newWork('Daily'), attempts: [{ state: 'running' }] });
  writeFileSync(record, original);
  writeFileSync(path.join(legacy, 'parent.lock'), '');
  assert.equal(reviewDirectory(lab, 'another', 'daily'), legacy);
  assert.throws(() => updateLedger(reviewDirectory(lab, 'next', 'daily'), () => newWork('daily')), { code: 'EEXIST' });
  mkdirSync(path.join(lab.root, 'control', 'another', 'work', 'DAILY'), { recursive: true });
  assert.throws(() => reviewDirectory(lab, 'old', 'Daily'), /ambiguous/);
  assert.equal(readFileSync(record, 'utf8'), original);
});

test('新旧台帳が併存するときは空のディレクトリでも勝手に選ばない', t => {
  const lab = fixture(t);
  mkdirSync(reviewDirectory(lab, 'one', 'daily'), { recursive: true });
  mkdirSync(path.join(lab.root, 'control', 'old', 'work', 'daily'), { recursive: true });
  assert.throws(() => reviewDirectory(lab, 'one', 'daily'), /ambiguous/);
});

test('不正な識別子・別の場所へのリンク・共有された台帳を拒否する', t => {
  const lab = fixture(t);
  for (const job of ['..', 'a/b', 'a\\b', 'nul', 'COM1', 'x'.repeat(65)])
    assert.throws(() => reviewDirectory(lab, 'run', job), /invalid/);
  assert.throws(() => reviewDirectory(lab, '../run', 'daily'), /invalid/);
  const work = path.join(lab.root, 'control', 'old', 'work');
  const outside = path.join(lab.root, 'jobs');
  mkdirSync(work, { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, path.join(work, 'daily'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => reviewDirectory(lab, 'run', 'daily'), /invalid/);
  const other = path.join(work, 'other');
  mkdirSync(other);
  writeFileSync(path.join(outside, 'original'), '{}');
  linkSync(path.join(outside, 'original'), path.join(other, 'work.json'));
  assert.throws(() => reviewDirectory(lab, 'run', 'other'), /invalid review ledger/);
});
