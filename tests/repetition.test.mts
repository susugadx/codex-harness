import test from 'node:test';
import assert from 'node:assert/strict';
import { findRepetitions, type Activity } from '../scripts/lib/repetition.mts';

const setup: Activity = {
  project: 'P', workId: 'W', event: 'prepare-v1', kind: 'script', operation: 'seed-fixture',
  cause: 'missing-template', revision: 'R1', input: 'sample', environment: 'win',
  purpose: 'smoke', reason: 'routine',
};

test('同じ準備の複製、指示待ち、復旧の原本を一度ずつ返す', () => {
  const wait = { ...setup, kind: 'waiting', operation: 'confirm', cause: 'self-limit' } as const;
  const recovery = { ...setup, kind: 'recovery', operation: 'restore', cause: 'lost-cache' } as const;
  const result = findRepetitions([
    setup, { ...setup, event: 'prepare-v2' }, setup,
    { ...wait, event: 'a' }, { ...wait, event: 'b' },
    { ...recovery, event: 'c' }, { ...recovery, event: 'd', project: 'Q' },
  ]);
  assert.deepEqual(result.candidates, [
    { kind: 'script', operation: 'seed-fixture', cause: 'missing-template', projects: ['P'],
      evidence: ['["P","W","prepare-v1"]', '["P","W","prepare-v2"]'] },
    { kind: 'waiting', operation: 'confirm', cause: 'self-limit', projects: ['P'],
      evidence: ['["P","W","a"]', '["P","W","b"]'] },
    { kind: 'recovery', operation: 'restore', cause: 'lost-cache', projects: ['P', 'Q'],
      evidence: ['["P","W","c"]', '["Q","W","d"]'] },
  ]);
});

test('同じ操作でも版・入力・環境・目的・原因が違えば別。必須の確認と取得復旧を保つ', () => {
  const check = { ...setup, kind: 'check', operation: 'test' } as const;
  const result = findRepetitions([
    check, check, { ...check, event: '2', revision: 'R2' }, { ...check, event: '3', input: 'other' },
    { ...check, event: '4', environment: 'linux' }, { ...check, event: '5', purpose: 'acceptance' },
    { ...check, event: '6', cause: 'changed-contract' },
    { ...check, event: '7', reason: 'required' }, { ...check, event: '8', reason: 'independent' },
    { ...check, event: '9', reason: 'revalidation' }, { ...check, event: '10', reason: 'retrievalFailure' },
  ]);
  assert.deepEqual(result.candidates, []);
  assert.equal(result.isolated.length, 6);
  assert.equal(result.protectedEvents.length, 4);
});

test('欠測・競合の写しで単発を反復にしない', () => {
  const rows = [setup, { ...setup, reason: 'required' } as const, { ...setup, event: '2' },
    { ...setup, event: '3', revision: ' ' }, { ...setup, event: '4', cause: undefined }];
  for (const history of [rows, rows.toReversed()]) {
    const result = findRepetitions(history);
    assert.equal(result.uncertain.length, 3);
    assert.deepEqual(result.isolated, ['["P","W","2"]']);
    assert.deepEqual(result.candidates, []);
  }
});
