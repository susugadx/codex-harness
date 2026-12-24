import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveCommand } from '../scripts/lib/agent-archive.mjs';
import { sha256 } from '../scripts/lib/target.mjs';
import { finish, readLedger, reserve, resumeLedger, settle } from '../scripts/lib/work.mjs';
import { ledgerRecord, list } from '../scripts/lib/work-trials.mjs';
import { externalReviews } from './helpers/review-input.mts';
import { setup } from './helpers/space.mts';

const parent = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
const head = '3'.repeat(40), targetId = sha256('tree');
const before = {
  child, scope: sha256('scope'), proof: sha256('before'), mcp: 4, committedBytes: 8192, privateResidentBytes: 3000,
  history: sha256('history'), review: sha256('review'), otherWork: sha256('other'),
};
const after = { ...before, proof: sha256('after'), mcp: 3, committedBytes: 4000, privateResidentBytes: 3010 };
const operation = { child, outcome: 'archived', proof: sha256('result') };

type Reply = ReturnType<typeof archiveCommand>;

function candidate(reply: Reply) {
  assert.equal(reply.status, 'candidate');
  return reply;
}

function prepared(reply: Reply) {
  assert.equal(reply.status, 'prepared');
  return reply;
}

function held(reply: Reply) {
  assert.equal(reply.status, 'hold');
  return reply.reason;
}

function readAttempts(dir: string) {
  const work = readLedger(dir);
  assert.ok(work && list(work.attempts));
  return work.attempts;
}

function fixture(t: TestContext, host = setup(t), workId = 'Example', running = false) {
  const task = host.job(workId);
  task.complete();
  const { root, home } = host;
  const { dir } = task;
  const key = { workId, attempt: 'dev', parent, child };
  const match = { ...key, role: 'worker' as const, agent: 'developer', kind: 'subagent' };
  resumeLedger(dir, workId, work => {
    reserve(work, { id: key.attempt, role: match.role, agent: match.agent }, 4);
    if (!running) settle(work, key.attempt, 'completed', 5);
    return work;
  });
  const live = {
    actor: parent, capability: 'official-child-archive', matches: [match], inventory: sha256('inventory'),
    execution: 'finished', writing: 'stopped', archive: 'open', children: [], dependencies: [], pending: [], reuse: [],
  };
  const evidence = {
    targetId, workDigest: sha256(JSON.stringify(readLedger(dir))), requiredTests: ['suite'],
    tests: [{ name: 'suite', targetId, exit: 0, count: 1, source: 'process' }],
    reviews: externalReviews({ workId, targetId, head, localRef: 'local', cloudRef: 'cloud',
      mappingEvidence: 'mapping', ciEvidence: 'CI' }),
    findingDispositions: [], outstanding: [],
  };
  const confirmation = { head, merged: sha256('merge'), accepted: sha256('acceptance'),
    collected: sha256('collected'), retained: sha256('retained'), unused: sha256('unused') };
  const request = { ...key, live, evidence, confirmation };
  const call = (command: string, input: unknown = request) => archiveCommand(root, dir, command, input);
  const prepare = (plan: string) => ({ ...request, approval: { plan, proof: sha256('approval') }, before });
  const result = (receipt: string) => ({ ...key, receipt, operation, after });
  return { host, task, dir, root, home, request, key, call, prepare, result };
}

test('終了済み一件に承認と実測を結び、別仕事からも中断再送を拒む', t => {
  const { call, prepare, result, host, dir } = fixture(t);
  const other = fixture(t, host, 'Other');
  const { plan } = candidate(call('plan'));
  const alternative = candidate(other.call('plan'));
  assert.match(plan, /^[a-f0-9]{64}$/);
  assert.notEqual(alternative.plan, plan);
  const { receipt } = prepared(call('prepare', prepare(plan)));
  assert.match(receipt, /^[a-f0-9]{64}$/);
  assert.equal(held(call('prepare', prepare(plan))), 'already-prepared');
  assert.equal(held(other.call('prepare', other.prepare(alternative.plan))), 'already-prepared');
  assert.equal(held(other.call('record', other.result(receipt))), 'receipt-required');
  assert.equal(held(call('record', result(sha256('wrong')))), 'receipt-required');
  const report = call('record', result(receipt));
  assert.equal(report.status, 'recorded');
  assert.equal(report.verified, true);
  assert.deepEqual(report.delta, { mcp: -1, committedBytes: -4192, privateResidentBytes: 10 });
  assert.deepEqual(report.preserved, { history: true, review: true, otherWork: true });
  assert.equal(held(call('record', result(receipt))), 'already-recorded');
  assert.equal(held(call('plan')), 'already-recorded');
  assert.equal(readAttempts(dir).length, 2);
});

test('completed でも起動の一意性、公式機能、実行・書込終了、子・依存・再利用の確認が必要', t => {
  const { request, call, prepare } = fixture(t);
  const { live } = request;
  const match = live.matches[0];
  const valid = prepare(candidate(call('plan')).plan);
  for (const change of [
    { actor: child }, { matches: [] }, { matches: [match, match] }, { matches: [{ ...match, kind: 'chat' }] },
    { matches: [{ ...match, agent: 'other' }] }, { matches: [{ ...match, child: parent }] },
    { execution: 'running' }, { writing: 'active' }, { children: ['nested'] }, { dependencies: ['elsewhere'] },
    { reuse: ['later'] }, { pending: ['uncollected'] }, { archive: 'archived' }, { inventory: true },
  ]) {
    const changed = { ...live, ...change };
    assert.equal(call('plan', { ...request, live: changed }).status, 'hold');
    assert.equal(call('prepare', { ...valid, live: changed }).status, 'hold');
  }
  assert.equal(held(call('plan', { ...request, attempt: 'build' })), 'trial-unavailable');
  assert.equal(held(call('plan', { ...request, child: child.replace('2', 'A') })), 'identity-unverified');
  assert.equal(held(call('plan', { ...request, live: { ...live, capability: 'none' } })), 'unsupported');
  assert.equal(held(call('prepare', { ...valid, approval: true })), 'approval-required');
  assert.equal(held(call('prepare', { ...valid, before: { ...before, mcp: null } })), 'baseline-required');
  assert.equal(call('prepare', valid).status, 'prepared');
});

test('終了判定と統合・受入、承認した対象、準備直前の仕事全体の予約を照合する', t => {
  const { task, call, request, prepare } = fixture(t);
  const { evidence, confirmation } = request;
  const valid = prepare(candidate(call('plan')).plan);
  for (const change of [
    { tests: [] }, { findingDispositions: undefined }, { outstanding: ['rework'] },
    { workDigest: sha256('old') }, { work: {} }, { reviews: { ...evidence.reviews, head: '7'.repeat(40) } },
    { reviews: { ...evidence.reviews, ci: { ...evidence.reviews.ci, passed: false } } },
  ]) assert.equal(call('prepare', { ...valid, evidence: { ...evidence, ...change } }).status, 'hold');
  for (const name of Object.keys(confirmation))
    assert.equal(call('prepare', { ...valid, confirmation: { ...confirmation, [name]: true } }).status, 'hold');
  assert.equal(held(call('prepare', { ...valid, confirmation: { ...confirmation, accepted: sha256('new') } })),
    'approval-required');
  const { generation } = task.started(512);
  assert.equal(held(call('prepare', valid)), 'reservation-pending');
  task.end(generation);
  assert.equal(held(call('prepare', valid)), 'approval-required');
  assert.equal(call('prepare', prepare(candidate(call('plan')).plan)).status, 'prepared');
});

test('終了時の残件一覧を省略できる通常判定でも、整理には明示した空配列を求める', t => {
  const { call, dir, request, prepare } = fixture(t);
  const { outstanding, workDigest, ...rest } = request.evidence;
  const work = readLedger(dir);
  assert.ok(work);
  assert.equal(finish({ ...rest, work }).status, '技術完了・受け入れ待ち');
  const missing = { ...rest, workDigest };
  const valid = prepare(candidate(call('plan')).plan);
  assert.equal(held(call('plan', { ...request, evidence: missing })), 'finish-required');
  assert.equal(held(call('prepare', { ...valid, evidence: missing })), 'finish-required');
  assert.equal(call('prepare', valid).status, 'prepared');
});

test('初回から表示が違う対象や先端不明なら保留し、終了証拠と一致する表示だけ受け付ける', t => {
  const { call, dir, prepare, result } = fixture(t);
  const file = join(dir, 'dashboard-current.json');
  const display = { reviewRound: 1, head, targetId, hold: null };
  const show = (change: object) => writeFileSync(file, JSON.stringify({ ...display, ...change }));
  show({});
  const valid = prepare(candidate(call('plan')).plan);
  const changes = [{ targetId: sha256('new') }, { head: '8'.repeat(40) }, { head: null }, { head: undefined }];
  const actual = changes.map(change => {
    show(change);
    return [call('plan').status, held(call('prepare', valid))];
  });
  assert.deepEqual(actual, changes.map(() => ['hold', 'dashboard-hold']));
  show({});
  const { receipt } = prepared(call('prepare', valid));
  const recorded = call('record', result(receipt));
  assert.equal(recorded.status, 'recorded');
  assert.equal(recorded.verified, true);
});

test('実行中、排他中、再開追跡中、手動表示で保留中の対象は残す', t => {
  assert.equal(held(fixture(t, setup(t), 'Active', true).call('plan')), 'trial-unavailable');
  for (const [file, reason] of [['parent.lock', 'busy-or-existing'], ['continuation.started', 'resume-tracked'],
    ['continuation.pending', 'resume-tracked'], ['dashboard-current.json', 'dashboard-hold']]) {
    const { call, dir, prepare } = fixture(t);
    const input = prepare(candidate(call('plan')).plan);
    writeFileSync(join(dir, file), JSON.stringify({ reviewRound: 1, head, targetId, hold: 'user' }));
    assert.equal(held(call('prepare', input)), reason);
  }
});

test('欠測、影響、応答不明、取り消しでは減少しても成功にしない。通常の再開を維持する', t => {
  for (const change of [
    { ...after, history: null }, { ...after, review: sha256('different') },
    { ...after, otherWork: sha256('changed') }, { ...after, committedBytes: null },
    { ...after, scope: sha256('other-scope') }, { ...after, proof: before.proof },
  ]) {
    const { call, prepare, result } = fixture(t);
    const { receipt } = prepared(call('prepare', prepare(candidate(call('plan')).plan)));
    const report = call('record', { ...result(receipt), after: change });
    assert.equal(report.status, 'recorded');
    assert.equal(report.verified, false);
  }
  for (const outcome of ['cancelled', 'unknown', 'failed', 'archived']) {
    const { call, prepare, dir, key, result } = fixture(t);
    const { receipt } = prepared(call('prepare', prepare(candidate(call('plan')).plan)));
    const resume = () => resumeLedger(dir, key.workId, work => {
      reserve(work, { id: 'next', task: 'next', role: 'parent', agent: 'lead' }, 6);
      return work;
    });
    if (outcome === 'archived') resume();
    const report = call('record', { ...result(receipt), operation: { ...operation, outcome } });
    assert.equal(report.status, 'recorded');
    assert.equal(report.verified, false);
    if (outcome !== 'archived') resume();
    const last = readAttempts(dir).at(-1);
    assert.ok(ledgerRecord(last));
    assert.equal(last.state, 'running');
  }
});

test('発行後に再開記録や表示だけ変わったら結果を残し確認を保留する。ゼロ差は欠測と区別する', t => {
  for (const file of [null, 'continuation.started', 'dashboard-current.json', 'broken']) {
    const { dir, call, prepare, result } = fixture(t);
    const { receipt } = prepared(call('prepare', prepare(candidate(call('plan')).plan)));
    if (file === 'broken') writeFileSync(join(dir, 'dashboard-current.json'), '{');
    else if (file) writeFileSync(join(dir, file), JSON.stringify({ reviewRound: 1, head, targetId, hold: null }));
    const report = call('record', { ...result(receipt), after: { ...before, proof: sha256('observed-again') } });
    assert.equal(report.status, 'recorded');
    assert.equal(report.stable, file === null);
    assert.equal(report.verified, file === null);
    assert.deepEqual(report.delta, { mcp: 0, committedBytes: 0, privateResidentBytes: 0 });
  }
});

test('発行途中の記録、共有リンクや残った結果を読み替えたり上書きしたりしない', t => {
  const { call, prepare, result, root } = fixture(t);
  const input = prepare(candidate(call('plan')).plan);
  const file = join(root, 'agent-archive-' + sha256(child) + '.prepared.json');
  writeFileSync(file, '{');
  assert.equal(held(call('prepare', input)), 'already-prepared');
  assert.equal(call('record', result(sha256('unknown'))).status, 'hold');
  assert.equal(readFileSync(file, 'utf8'), '{');
  const next = fixture(t);
  const { receipt } = prepared(next.call('prepare', next.prepare(candidate(next.call('plan')).plan)));
  const shared = join(next.root, 'agent-archive-' + sha256(child) + '.prepared.json');
  linkSync(shared, shared + '.alias');
  assert.equal(next.call('record', next.result(receipt)).status, 'hold');
});

function cli(t: TestContext) {
  const { dir, home, request, prepare, result } = fixture(t);
  const entry = fileURLToPath(new URL('../scripts/agent-archive.mjs', import.meta.url));
  const preload = 'import os from "node:os"; os.homedir = () => process.env.TEST_HOME;';
  const run = (command: string, input: unknown, exit: number) => {
    const proc = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
      entry, command, dir], { windowsHide: true, encoding: 'utf8', env: { ...process.env, TEST_HOME: home },
      input: typeof input === 'string' ? input : JSON.stringify(input) });
    assert.equal(proc.status, exit, proc.stdout + proc.stderr);
    assert.equal(proc.stderr, '');
    const reply: unknown = JSON.parse(proc.stdout);
    assert.ok(ledgerRecord(reply));
    return reply;
  };
  return { request, prepare, result, run };
}

test('CLI は本人専用ホームの実台帳だけを使い、不正入力の本文を返さない', t => {
  const { request, prepare, result, run } = cli(t);
  assert.deepEqual(run('plan', '{private', 2), { status: 'hold', reason: 'invalid-input' });
  if (process.platform !== 'win32') {
    assert.equal(run('plan', request, 2).reason, 'unsupported');
    return;
  }
  const { plan } = run('plan', request, 0);
  assert.ok(typeof plan === 'string');
  const input = prepare(plan);
  const { receipt } = run('prepare', input, 0);
  assert.ok(typeof receipt === 'string');
  assert.equal(run('prepare', input, 2).reason, 'already-prepared');
  assert.equal(run('record', result(receipt), 0).verified, true);
  assert.equal(run('prepare', input, 2).reason, 'already-recorded');
});

test('CLI は記録を保存しても操作の結果が不明なら終了値2を返す', { skip: process.platform !== 'win32' }, t => {
  const { request, prepare, result, run } = cli(t);
  const { plan } = run('plan', request, 0);
  assert.ok(typeof plan === 'string');
  const { receipt } = run('prepare', prepare(plan), 0);
  assert.ok(typeof receipt === 'string');
  const reply = run('record', { ...result(receipt), operation: { ...operation, outcome: 'unknown' } }, 2);
  assert.equal(reply.status, 'recorded');
  assert.equal(reply.verified, false);
});
