import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { writeFileSync, readFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resume, type RequestFields } from '../scripts/lib/resume.mjs';
import { fixture, fix, parent, workId, readWork, type Writer } from './helpers/edit-fixture.mts';
import { sha256 } from '../scripts/lib/target.mjs';
import { ledgerRecord, list } from '../scripts/lib/work-trials.mjs';
import { resumeLedger } from '../scripts/lib/work.mjs';

const cli = fileURLToPath(new URL('../scripts/resume.mjs', import.meta.url));
interface Mandate {
  actor: string; lead: string; order: number; instruction: string;
  scope: string; limits: string; explicit: true; next: string; stallMs: number;
}
interface Assignment { workId: string; start: number; attempt: string; agent: string }
const mandate = { actor: 'owner', lead: 'owner', order: 1, instruction: 'owner1',
  scope: 'change1', limits: 'keep1', explicit: true, next: 'inspect', stallMs: 60000 } satisfies Mandate;
const decision = { idle: true, authorized: true, order: 1, decision: '1' } satisfies { idle: true; authorized: true; order: number; decision: string };
const display = { reviewRound: 1, targetId: 'a'.repeat(64), head: null } satisfies {
  reviewRound: number; targetId: string; head: string | null;
};
type State = ReturnType<typeof resume>;
type Notice = Pick<State, 'token'>;
function setup(t: TestContext, initial: Writer = parent) {
  const f = fixture(t);
  f.start(initial);
  const ticket = f.check(initial);
  assert.ok(typeof ticket.start === 'number');
  const key = { workId, start: ticket.start, attempt: initial.id, agent: initial.agent } satisfies Assignment;
  const run = (command: string, options: RequestFields = {}) => resume(command, f.dir, f.root, { ...key, ...options });
  const init = run('init', mandate);
  const request = (state: Notice, extra: RequestFields = {}) =>
    ({ ...key, token: state.token, actor: 'owner', proof: 'entry1', next: 'fix', ...extra });
  const change = (command: string, state: Notice, extra?: RequestFields) => run(command, request(state, extra));
  return { ...f, ticket, key, run, init, request, change };
}

type Setup = ReturnType<typeof setup>;

function fields(value: unknown) {
  assert.ok(ledgerRecord(value));
  return value;
}

async function send(f: Setup, command: string, input: string | Buffer) {
  const child = spawn(process.execPath, [cli, command, f.dir, f.root], { windowsHide: true });
  let text = '', diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', (data: string) => { diagnostic += data; });
  child.stdout.setEncoding('utf8').on('data', (data: string) => { text += data; });
  const closed = once(child, 'close');
  child.stdin.end(input);
  await closed;
  const reply: unknown = JSON.parse(text);
  return { code: child.exitCode, reply, diagnostic };
}

async function call(f: Setup, command: string, input: RequestFields) {
  const { code, reply } = await send(f, command, JSON.stringify(input));
  const { claimed, token, record } = fields(reply);
  return { code, claimed, token, record };
}

async function show(f: Setup, key: Pick<Assignment, 'workId' | 'start'>) {
  const result = await call(f, 'show', key);
  assert.equal(result.code, 0);
  const { token, record } = result;
  assert.ok(typeof token === 'string');
  return { ...result, token, record: fields(record) };
}

test('別の端末も同じ進捗を読み、同時通知で同じ担当の再開を一度だけ確保する', async t => {
  const f = setup(t);
  const seen = await show(f, f.key);
  assert.equal(seen.token, f.init.token);
  assert.equal(seen.claimed, false);
  assert.equal(seen.record.lead, 'owner');
  assert.equal(seen.record.agent, 'lead');
  const input = f.request(seen, decision);
  const results = await Promise.all([call(f, 'claim', input), call(f, 'claim', input)]);
  assert.deepEqual(results.map(r => r.code).sort(), [0, 1]);
  assert.equal(results.filter(r => r.claimed).length, 1);
  const interrupted = await show(f, f.key);
  assert.equal(fields(interrupted.record.claim).id, seen.token);
  assert.equal(interrupted.claimed, false);
  assert.throws(() => f.change('claim', interrupted, { ...decision, decision: '2' }));
  assert.throws(() => f.change('resolve', interrupted, { claim: seen.token, outcome: 'not-sent' }));
  const safe = f.change('resolve', interrupted, { claim: seen.token, outcome: 'not-sent', idle: true });
  assert.throws(() => f.change('claim', safe, decision));
  assert.ok(f.change('claim', safe, { ...decision, decision: '2' }).claimed);
  const { attempts } = readWork(f.dir);
  assert.ok(list(attempts));
  assert.equal(attempts.length, 1);
});

test('標準入力は UTF-8 で 8 KiB まで。破損・超過や排他中は入力を開示しない', async t => {
  const f = setup(t);
  const text = JSON.stringify({ ...f.key, note: '非公開' });
  const padded = text + ' '.repeat(8192 - Buffer.byteLength(text));
  for (const input of [padded.slice(0, -1), padded]) {
    const output = await send(f, 'show', input);
    assert.equal(output.code, 0);
    assert.equal(fields(output.reply).token, f.init.token);
  }
  const invalid = Buffer.from(text);
  invalid[invalid.indexOf('非')] = 0xff;
  for (const input of [padded + ' ', text.slice(0, -1), invalid]) {
    const output = await send(f, 'show', input);
    assert.equal(output.code, 1);
    assert.deepEqual(output.reply, { claimed: false, reason: 'unverified' });
    assert.equal(output.diagnostic, '');
  }
  const lock = join(f.dir, 'parent.lock');
  writeFileSync(lock, 'occupied', { flag: 'wx' });
  const busy = await send(f, 'show', text);
  assert.equal(busy.code, 1);
  assert.deepEqual(busy.reply, { claimed: false, reason: 'busy-or-pending' });
  assert.equal(busy.diagnostic, '');
  assert.equal(readFileSync(lock, 'utf8'), 'occupied');
});

const reverseKeys = (object: unknown) => Object.fromEntries(Object.entries(fields(object)).reverse());

test('試行のキー順だけが変われば旧トークンを失効させ、再照合後に一度だけ再開できる', t => {
  const f = setup(t);
  resumeLedger(f.dir, workId, work => {
    assert.ok(list(work.attempts));
    return { ...work, attempts: work.attempts.map(reverseKeys) };
  });
  const seen = f.run('show');
  assert.notEqual(seen.token, f.init.token);
  assert.notEqual(seen.holdToken, f.init.holdToken);
  assert.throws(() => f.change('hold', f.init, { token: f.init.holdToken, hold: 'user' }));
  assert.throws(() => f.change('claim', f.init, decision));
  assert.ok(f.change('claim', seen, decision).claimed);
  const pending = f.run('show');
  assert.throws(() => f.change('claim', pending, { ...decision, decision: '2' }));
  f.change('resolve', pending, { claim: seen.token, idle: true, outcome: 'finished' });
  f.collect(f.ticket);
  assert.equal(f.run('show').state, 'completed');
});

test('旧記録は保存時のキー順で照合し、追跡先変更後は入れ子のキー順も問わない', t => {
  const f = setup(t);
  const path = join(f.dir, 'continuation.json');
  const saved: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const record = fields(fields(saved).record);
  const { state, ...source } = f.ticket.attempt;
  record.source = sha256(JSON.stringify(source));
  const legacy = JSON.stringify({ record, checksum: sha256(JSON.stringify(record)) });
  writeFileSync(path, legacy);
  assert.equal(f.run('show').record.source, record.source);
  const reorder = () => resumeLedger(f.dir, workId, work => {
    assert.ok(list(work.attempts));
    return { ...work, attempts: work.attempts.map(reverseKeys) };
  });
  reorder();
  assert.throws(() => f.run('show'));
  assert.equal(readFileSync(path, 'utf8'), legacy);
  reorder();
  f.collect(f.ticket);
  f.start(fix);
  // 将来追加される試行情報を含む台帳を模す。
  const file = join(f.dir, 'work.json');
  const ledger = readWork(f.dir);
  assert.ok(list(ledger.attempts));
  const extra = [{ z: 1, a: 2 }];
  fields(ledger.attempts[1]).extra = extra;
  writeFileSync(file, JSON.stringify(ledger));
  const next = f.change('follow', f.run('show'), { idle: true, newAttempt: fix.id, newAgent: fix.agent });
  resumeLedger(f.dir, workId, work => {
    assert.ok(list(work.attempts));
    const trial = fields(work.attempts[1]);
    assert.ok(list(trial.extra));
    trial.extra = trial.extra.map(reverseKeys);
    work.attempts[1] = reverseKeys(trial);
    return work;
  });
  assert.equal(f.run('show', { attempt: fix.id }).record.source, next.record.source);
  extra[0].a = 3;
  writeFileSync(file, JSON.stringify(ledger));
  assert.throws(() => f.run('show', { attempt: fix.id }));
});

test('試行の値や所有パスの配列順が変わったら照合できない', t => {
  const f = setup(t);
  for (const change of [{ task: 'other' }, { writes: [...parent.writes].reverse() }]) {
    const ledger = readWork(f.dir);
    assert.ok(list(ledger.attempts));
    ledger.attempts[0] = { ...f.ticket.attempt, ...change };
    writeFileSync(join(f.dir, 'work.json'), JSON.stringify(ledger));
    assert.throws(() => f.run('show'));
  }
});

test('回収・統括交代・試行変更後も仕事内の古い判断では確保できない', t => {
  const f = setup(t);
  let state = f.init;
  for (const id of ['1', '2']) {
    const active = f.change('claim', state, { ...decision, decision: id });
    state = f.change('resolve', active, { claim: fields(active.record.claim).id, outcome: 'finished', idle: true });
  }
  assert.throws(() => f.change('claim', state, decision));
  f.change('instruct', state, { ...mandate, actor: 'new', lead: 'new', order: 2, instruction: 'owner2',
    accepted: 'new', previous: 'owner', released: true });
  f.collect(f.ticket);
  f.start(fix);
  const next = f.change('follow', f.run('show'), { actor: 'new', idle: true, newAttempt: fix.id, newAgent: fix.agent });
  const claim = (id: unknown) => f.change('claim', next, { ...decision, attempt: fix.id, actor: 'new', order: 2, decision: id });
  for (const bad of ['1', '2', '4', '03', '3.0', 3, ['3'], undefined]) assert.throws(() => claim(bad));
  assert.ok(claim('3').claimed);
});

test('設計の再評価と再開は現統括が行い、古い通知・担当・別作業先は拒む', t => {
  const f = setup(t);
  const wait = f.change('hold', f.init, { hold: 'design' });
  assert.throws(() => f.change('claim', f.init, decision));
  assert.throws(() => f.change('claim', wait, decision));
  const approve = { ...decision, assessment: 'advice1' };
  for (const error of [{ actor: 'lead' }, { agent: 'other' }, { order: 2 }, { start: 0 },
    { attempt: 'other' }, { authorized: false }, { idle: false }])
    assert.throws(() => f.change('claim', wait, { ...approve, ...error }));
  assert.throws(() => resume('claim', f.dir, fixture(t).root, f.request(wait, approve)));
  assert.ok(f.change('claim', wait, approve).claimed);
});

test('本人判断と停止・撤回は通常判断で解除せず、別の仕事は進める', t => {
  const f = setup(t), g = setup(t);
  let state = f.init;
  for (const hold of ['approval', 'user', 'revoked']) {
    state = f.change('hold', state, { hold, proof: hold + '1' });
    assert.equal(state.record.hold, hold);
    assert.throws(() => f.change('claim', state, decision));
    assert.throws(() => f.change('progress', state));
  }
  assert.ok(g.change('claim', g.init, decision).claimed);
  const transfer = { ...mandate, actor: 'new', lead: 'new', order: 2, instruction: 'owner2',
    accepted: 'new', previous: 'owner', released: true };
  for (const wrong of [{ order: 1 }, { previous: 'other' }, { explicit: false },
    { accepted: 'owner' }, { released: false }, { instruction: 'owner1' }])
    assert.throws(() => f.change('instruct', state, { ...transfer, ...wrong }));
  const assigned = f.change('instruct', state, transfer);
  assert.equal(assigned.record.hold, 'revoked');
  assert.throws(() => f.change('claim', assigned, { ...decision, actor: 'new', order: 2 }));
  assert.throws(() => f.change('claim', state, { ...decision, actor: 'new', order: 2 }));
  const renewal = { ...transfer, previous: 'new', order: 3, instruction: 'owner3',
    lift: { reauthorize: [state.record.holdRef] } };
  for (const lift of [{ resume: ['revoked1'] }, { reauthorize: ['wrong'] }, { other: ['user1'] }, {}, []])
    assert.throws(() => f.change('instruct', assigned, { ...renewal, lift }));
  const stopped = f.change('instruct', assigned, renewal);
  assert.equal(stopped.record.hold, 'user');
  const pending = f.change('instruct', stopped, { ...renewal, order: 4, instruction: 'owner4',
    lift: { resume: ['user1'] } });
  assert.equal(pending.record.hold, 'approval');
  assert.throws(() => f.change('claim', pending, { ...decision, actor: 'new', order: 4 }));
  const cleared = f.change('instruct', pending, { ...renewal, order: 5, instruction: 'owner5',
    lift: { approve: ['approval1'] } });
  assert.throws(() => f.change('claim', cleared, { ...decision, order: 5 }));
  assert.ok(f.change('claim', cleared, { ...decision, actor: 'new', order: 5 }).claimed);
});

test('本人停止と設計保留の順序にかかわらず両方の解除条件を確認する', t => {
  for (const order of [['user', 'design'], ['design', 'user']]) {
    const f = setup(t);
    let state = f.init;
    for (const hold of order) state = f.change('hold', state, { hold, proof: hold + '1' });
    assert.equal(state.record.hold, 'user');
    assert.deepEqual(state.record.blocks, { user: ['user1'], design: ['design1'] });
    assert.throws(() => f.change('claim', state, { ...decision, assessment: 'review' }));
    const cleared = f.change('instruct', state, { ...mandate, order: 2, instruction: 'owner2',
      previous: 'owner', accepted: 'owner', released: true, lift: { resume: ['user1'] } });
    assert.equal(cleared.record.hold, 'design');
    assert.throws(() => f.change('claim', cleared, { ...decision, order: 2 }));
    assert.ok(f.change('claim', cleared, { ...decision, order: 2, assessment: 'review' }).claimed);
  }
});

test('設計保留を次の予約へ持ち越し、割当不明の端末は照会だけできる', async t => {
  const f = setup(t);
  f.change('hold', f.init, { hold: 'design' });
  f.collect(f.ticket, 'stopped');
  f.start(fix);
  const next = f.change('follow', f.run('show'), { idle: true, newAttempt: fix.id, newAgent: fix.agent });
  assert.equal(next.record.hold, 'design');
  assert.equal(next.claimed, false);
  const lookup = { workId, start: f.key.start };
  const seen = await show(f, lookup);
  assert.equal(seen.record.attempt, fix.id);
  assert.equal(seen.token, next.token);
  assert.throws(() => resume('show', f.dir, f.root, { ...lookup, attempt: fix.id }));
  assert.throws(() => f.run('show'));
  assert.throws(() => f.change('claim', seen, { ...decision, attempt: fix.id }));
  const args = { ...decision, assessment: 'design2', attempt: fix.id };
  assert.throws(() => f.change('claim', seen, { ...args, agent: undefined }));
  assert.ok(f.change('claim', seen, args).claimed);
});

const worker = { ...parent, role: 'worker', agent: 'dev' } satisfies Writer;

test('同名でも役の異なる予約や引取後の別担当に追跡を移さない', t => {
  for (const [first, other] of [[worker, parent], [parent, worker]]) {
    const f = setup(t, first);
    f.change('hold', f.init, { hold: 'design' });
    f.collect(f.ticket);
    f.start({ ...other, id: 'another', dependsOn: [first.id] });
    assert.throws(() => f.change('follow', f.run('show'),
      { idle: true, newAttempt: 'another', newAgent: other.agent }));
    assert.equal(f.run('show').record.hold, 'design');
  }
  const f = setup(t, worker);
  f.collect(f.ticket, 'stopped');
  const take = { ...fix, takeover: worker.id };
  f.start(take);
  f.collect(f.check(take));
  f.start({ ...fix, id: 'separate', role: 'worker', agent: worker.agent });
  assert.throws(() => f.change('follow', f.run('show'),
    { idle: true, newAttempt: 'separate', newAgent: worker.agent }));
  assert.equal(f.run('show').record.attempt, worker.id);
});

test('担当の再試行から正式に引き取り、再停止した親の次の試行へ追跡できる', t => {
  const f = setup(t, worker);
  f.change('hold', f.init, { hold: 'design' });
  f.collect(f.ticket, 'stopped');
  const retry = { ...fix, role: 'worker', agent: worker.agent, id: 'retry' } satisfies Writer;
  const take = { ...fix, takeover: retry.id };
  for (const trial of [retry, take]) {
    f.start(trial);
    f.collect(f.check(trial), 'stopped');
  }
  f.start({ ...fix, id: 'later', progress: 'b'.repeat(64) });
  const next = f.change('follow', f.run('show'), { idle: true, newAttempt: 'later', newAgent: parent.agent });
  assert.equal(next.role, 'parent');
  assert.equal(next.record.hold, 'design');
  assert.equal(next.claimed, false);
});

test('割込み後の停止は未送達の確認でも解除せず、表示側の保留も優先する', t => {
  const f = setup(t);
  const file = join(f.dir, 'dashboard-current.json');
  for (const hold of ['user', 'approval', 'design']) {
    writeFileSync(file, JSON.stringify({ ...display, hold }));
    const state = f.run('show');
    assert.equal(state.dashboard, hold);
    assert.throws(() => f.change('claim', state, decision));
  }
  writeFileSync(file, JSON.stringify(display));
  const paused = f.change('hold', f.run('show'), { hold: 'interrupted' });
  const active = f.change('claim', paused, decision);
  const stopped = f.change('hold', active, { hold: 'user' });
  const idle = f.change('resolve', stopped, { claim: paused.token, idle: true, outcome: 'finished' });
  assert.equal(idle.record.hold, 'user');
  assert.throws(() => f.change('claim', idle, { ...decision, decision: '2' }));
});

test('表示が壊れても正本の停止登録と照会はでき、表示の復旧だけでは解除されない', t => {
  const f = setup(t);
  const file = join(f.dir, 'dashboard-current.json');
  writeFileSync(file, '{');
  const unknown = f.run('show');
  assert.equal(unknown.dashboard, 'unknown');
  assert.throws(() => f.change('claim', unknown, decision));
  assert.throws(() => f.change('claim', unknown, { ...decision, token: unknown.holdToken }));
  const stopped = f.change('hold', f.init, { token: f.init.holdToken, hold: 'user' });
  assert.equal(stopped.record.hold, 'user');
  writeFileSync(file, JSON.stringify(display));
  assert.throws(() => f.change('hold', f.init, { token: f.init.holdToken, hold: 'design' }));
  const recovered = f.run('show');
  assert.equal(recovered.record.hold, 'user');
  assert.throws(() => f.change('claim', recovered, decision));
});

test('正本の設計再評価を表示に反映してから、旧試行を引き継ぎ再開する', t => {
  const f = setup(t);
  const file = join(f.dir, 'dashboard-current.json');
  const first = f.change('hold', f.init, { hold: 'design', proof: 'A' });
  const both = f.change('hold', first, { hold: 'design', proof: 'B' });
  writeFileSync(file, JSON.stringify({ ...display, hold: 'design' }));
  assert.throws(() => f.change('claim', f.run('show'), { ...decision, assessment: 'ok' }));
  f.collect(f.ticket);
  f.start(fix);
  const seen = f.run('show');
  const assess = { order: 1, assessment: 'checked', design: ['B', 'A'] };
  assert.throws(() => f.change('assess', both, assess));
  for (const invalid of [{ design: ['A'] }, { design: ['A', 'A'] }, { actor: 'other' },
    { order: 2 }, { assessment: undefined }])
    assert.throws(() => f.change('assess', seen, { ...assess, ...invalid }));
  const ready = f.change('assess', seen, assess);
  assert.equal(ready.claimed, false);
  assert.equal(ready.record.hold, null);
  assert.equal(ready.dashboard, 'design');
  const select = { idle: true, newAttempt: fix.id, newAgent: fix.agent };
  assert.throws(() => f.change('follow', ready, select));
  writeFileSync(file, JSON.stringify(display));
  const next = f.change('follow', f.run('show'), select);
  const active = f.change('claim', next, { ...decision, attempt: fix.id });
  assert.equal(active.record.assessment, 'checked');
  const extra = { attempt: fix.id };
  const added = f.change('hold', active, { ...extra, hold: 'design', proof: 'C' });
  const stop = f.change('hold', added, { ...extra, hold: 'user' });
  const result = f.change('assess', stop, { ...extra, ...assess, design: ['C'], assessment: 'again' });
  assert.equal(result.record.hold, 'user');
  assert.deepEqual(result.record.claim, active.record.claim);
});

test('仕事台帳の実読取は8 MiB以内で一度だけ。途中の増大も検出する', t => {
  const f = setup(t);
  // Windows の一時ディレクトリは短い名前や別の大文字小文字で渡されることがある。
  const path = join(fs.realpathSync.native(f.dir), 'work.json');
  const data = readFileSync(path);
  const limit = 8 * 1024 ** 2;
  const padded = Buffer.alloc(limit, ' ');
  data.copy(padded);
  writeFileSync(path, padded);
  assert.equal(f.run('show').token, f.init.token);
  fs.appendFileSync(path, ' ');
  assert.throws(() => f.run('show'));
  writeFileSync(path, data);
  const read = fs.readSync, open = fs.openSync;
  let ledger: number | undefined, bytes = 0, grow = true;
  const hooks = [
    t.mock.method(fs, 'openSync', (...[name, ...options]: Parameters<typeof open>) => {
      const fd = open(name, ...options);
      // 閉じた番号が別のファイルで再利用される。
      ledger = name === path ? fd : undefined;
      return fd;
    }),
    t.mock.method(fs, 'readSync', (fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number) => {
      if (fd === ledger && grow) { fs.appendFileSync(path, ' '); grow = false; }
      const count = read(fd, buffer, offset, length, null);
      if (fd === ledger) bytes += count;
      return count;
    }),
  ];
  syncBuiltinESMExports();
  try {
    assert.throws(() => f.run('show'));
    assert.equal(grow, false);
    assert.equal(bytes, data.length);
    bytes = 0;
    assert.ok(f.change('claim', f.init, decision).claimed);
    assert.equal(bytes, data.length + 1);
  } finally {
    for (const hook of hooks) hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('不完全な現況では確保と追跡先変更を保留し、完全な現況では許す', t => {
  const f = setup(t);
  const file = join(f.dir, 'dashboard-current.json');
  const select = { idle: true, newAttempt: fix.id, newAgent: fix.agent };
  for (const operation of ['claim', 'follow']) {
    for (const invalid of [{ reviewRound: 1 }, { ...display, targetId: 'a' },
      { ...display, head: undefined }, { ...display, head: ['a'.repeat(40)] }, { ...display, head: 'a' }]) {
      writeFileSync(file, JSON.stringify(invalid));
      const state = f.run('show');
      assert.equal(state.dashboard, 'unknown');
      assert.throws(() => f.change(operation, state, operation === 'claim' ? decision : select));
    }
    if (operation === 'claim') {
      f.collect(f.ticket);
      f.start(fix);
    }
  }
  writeFileSync(file, JSON.stringify({ ...display, head: 'b'.repeat(40) }));
  const next = f.change('follow', f.run('show'), select);
  assert.ok(f.change('claim', next, { ...decision, attempt: fix.id }).claimed);
});

test('追跡先の保存中に表示が変われば旧割当と保留を維持して旧通知を拒む', t => {
  for (const data of [JSON.stringify({ ...display, hold: 'user' }), '{']) {
    const f = setup(t);
    const file = join(f.dir, 'dashboard-current.json');
    writeFileSync(file, JSON.stringify(display));
    f.change('hold', f.run('show'), { hold: 'design' });
    f.collect(f.ticket);
    f.start(fix);
    const seen = f.run('show');
    const select = { idle: true, newAttempt: fix.id, newAgent: fix.agent };
    const rename = fs.renameSync;
    const hook = t.mock.method(fs, 'renameSync', (...[from, to]: Parameters<typeof rename>) => {
      if (typeof from === 'string' && from.endsWith('continuation.pending')) writeFileSync(file, data);
      rename(from, to);
    });
    syncBuiltinESMExports();
    try { assert.throws(() => f.change('follow', seen, select)); }
    finally { hook.mock.restore(); syncBuiltinESMExports(); }
    const before = f.run('show');
    assert.equal(before.record.attempt, parent.id);
    assert.equal(before.record.hold, 'design');
    assert.equal(before.record.claim, null);
    writeFileSync(file, JSON.stringify(display));
    assert.throws(() => f.change('follow', seen, select));
    const next = f.change('follow', f.run('show'), select);
    assert.equal(next.record.hold, 'design');
    assert.equal(next.record.attempt, fix.id);
  }
});

test('表示は2 MiBちょうどまで読み、サイズ検査後の増大でも読取量を制限する', t => {
  const f = setup(t);
  const file = join(f.dir, 'dashboard-current.json');
  const json = JSON.stringify({ ...display, hold: 'design' });
  const limit = 2 * 1024 ** 2;
  writeFileSync(file, json.padEnd(limit));
  assert.equal(f.run('show').dashboard, 'design');
  fs.appendFileSync(file, ' ');
  assert.equal(f.run('show').dashboard, 'unknown');
  writeFileSync(file, json);
  const read = fs.readSync, open = fs.openSync;
  let displayFd: number | undefined, bytes = 0;
  const hooks = [
    t.mock.method(fs, 'openSync', (...[path, ...rest]: Parameters<typeof open>) => {
      const fd = open(path, ...rest);
      if (String(path).endsWith('dashboard-current.json')) displayFd = fd;
      return fd;
    }),
    t.mock.method(fs, 'readSync', (fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number) => {
      if (fd === displayFd && !bytes) fs.appendFileSync(file, ' '.repeat(limit));
      const count = read(fd, buffer, offset, length, null);
      if (fd === displayFd) { bytes += count; displayFd = undefined; }
      return count;
    }),
  ];
  syncBuiltinESMExports();
  try {
    assert.equal(f.run('show').dashboard, 'unknown');
    assert.equal(bytes, Buffer.byteLength(json));
  } finally {
    for (const hook of hooks) hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('確保の公開直前に表示が停止・破損したら許可を返さず未送達として残す', t => {
  for (const data of [JSON.stringify({ ...display, hold: 'user' }), '{']) {
    const f = setup(t);
    const file = join(f.dir, 'dashboard-current.json');
    writeFileSync(file, JSON.stringify(display));
    const seen = f.run('show');
    const rename = fs.renameSync;
    const hook = t.mock.method(fs, 'renameSync', (...[from, to]: Parameters<typeof rename>) => {
      if (typeof from === 'string' && from.endsWith('continuation.pending')) writeFileSync(file, data);
      rename(from, to);
    });
    syncBuiltinESMExports();
    try { assert.throws(() => f.change('claim', seen, decision)); }
    finally { hook.mock.restore(); syncBuiltinESMExports(); }
    if (data === '{') assert.equal(f.run('show').dashboard, 'unknown');
    else assert.equal(f.run('show').dashboard, 'user');
    writeFileSync(file, JSON.stringify(display));
    const pending = f.run('show');
    assert.equal(fields(pending.record.claim).id, seen.token);
    assert.throws(() => f.change('claim', pending, { ...decision, decision: '2' }));
    const resolved = f.change('resolve', pending, { claim: seen.token, idle: true, outcome: 'not-sent' });
    assert.throws(() => f.change('claim', resolved, decision));
    assert.ok(f.change('claim', resolved, { ...decision, decision: '2' }).claimed);
  }
});

test('管理操作では担当の停滞を解消せず、進捗の再投入や時計の逆行を見逃さない', t => {
  const f = setup(t);
  assert.ok(typeof f.ticket.attempt.started === 'number');
  let now = f.ticket.attempt.started + mandate.stallMs - 1;
  t.mock.method(Date, 'now', () => now);
  assert.equal(f.run('show').stalled, false);
  now++;
  const paused = f.change('hold', f.init, { hold: 'interrupted' });
  assert.ok(paused.stalled);
  const claimed = f.change('claim', paused, decision);
  assert.ok(claimed.stalled);
  const idle = f.change('resolve', claimed, { claim: paused.token, outcome: 'not-sent', idle: true });
  assert.ok(idle.stalled);
  const alive = f.change('progress', idle, { proof: 'first' });
  assert.equal(alive.stalled, false);
  now += 100;
  const assigned = f.change('instruct', alive, { ...mandate, actor: 'new', lead: 'new', order: 2,
    instruction: 'owner2', accepted: 'new', previous: 'owner', released: true });
  const progress = (proof: string) => f.change('progress', assigned, { actor: 'new', proof });
  assert.throws(() => progress('first'));
  now--;
  assert.ok(f.run('show').stalled);
  assert.throws(() => progress('second'));
  const wait = f.change('hold', assigned, { actor: 'new', hold: 'user' });
  assert.ok(wait.stalled);
  assert.equal(wait.record.hold, 'user');
  assert.deepEqual(wait.record.progress, { at: alive.record.updated, proof: 'first' });
  assert.ok(typeof alive.record.updated === 'number');
  now = alive.record.updated + mandate.stallMs;
  assert.ok(f.run('show').stalled);
});

test('停滞の疑いと終了を区別し、回収後の新しい予約だけを追える', t => {
  const f = setup(t);
  assert.ok(typeof f.init.record.updated === 'number');
  let now = f.init.record.updated + mandate.stallMs;
  t.mock.method(Date, 'now', () => now);
  const stale = f.run('show');
  assert.ok(stale.stalled);
  assert.equal(stale.claimed, false);
  const alive = f.change('progress', stale, { proof: 'checkpoint' });
  assert.equal(alive.stalled, false);
  f.collect(f.ticket);
  const done = f.run('show');
  assert.equal(done.state, 'completed');
  assert.equal(done.stalled, false);
  assert.throws(() => f.change('claim', done, decision));
  f.start(fix);
  const select = { idle: true, newAttempt: fix.id, newAgent: fix.agent };
  assert.throws(() => f.change('follow', done, select));
  now += mandate.stallMs;
  const next = f.change('follow', f.run('show'), select);
  assert.equal(next.record.progress, null);
  assert.ok(next.stalled);
  assert.throws(() => f.run('show'));
  assert.ok(f.change('claim', next, { ...decision, attempt: fix.id }).claimed);
});

test('同種の別件をどちらから解除しても、移管後も未承認の根拠が一件残る', t => {
  for (const [first, second] of [['A', 'B'], ['B', 'A']]) {
    const f = setup(t);
    const add = (state: State, proof: string) => f.change('hold', state, { hold: 'approval', proof });
    const a = add(f.init, first);
    const both = add(add(a, second), first);
    assert.deepEqual(fields(both.record.blocks).approval, [first, second]);
    assert.throws(() => add(a, first));
    const grant = { ...mandate, previous: 'owner', accepted: 'owner', released: true,
      order: 2, instruction: 'approval2' };
    for (const approve of [[], [first, first], [first, 'missing'], first])
      assert.throws(() => f.change('instruct', both, { ...grant, lift: { approve } }));
    const partial = f.change('instruct', both, { ...grant, lift: { approve: ['B'] } });
    const move = { ...grant, actor: 'new', lead: 'new', accepted: 'new', order: 3, instruction: 'move3' };
    const assigned = f.change('instruct', partial, move);
    assert.deepEqual(fields(assigned.record.blocks).approval, ['A']);
    assert.throws(() => f.change('claim', assigned, { ...decision, order: 3, actor: 'new' }));
    const clear = f.change('instruct', assigned, { ...move, previous: 'new', order: 4,
      instruction: 'approval4', lift: { approve: ['A'] } });
    assert.ok(f.change('claim', clear, { ...decision, order: 4, actor: 'new' }).claimed);
  }
});

test('保留が4 KiBちょうどでも交代と一括解除の余地を残す', t => {
  const f = setup(t);
  const add = (state: State, proof: string) => f.change('hold', state, { hold: 'approval', proof });
  const refs = Array.from({ length: 49 }, (_, i) => String(i).padStart(80, 'a'));
  let state = refs.reduce(add, f.init);
  assert.throws(() => add(state, 'b'.repeat(13)));
  const last = 'b'.repeat(12);
  refs.push(last);
  state = add(state, last);
  assert.equal(Buffer.byteLength(JSON.stringify(state.record.blocks)), 4096);
  assert.throws(() => add(state, 'extra'));
  assert.deepEqual(fields(f.run('show').record.blocks).approval, refs);
  const lead = 'n'.repeat(80);
  const move = { ...mandate, actor: lead, lead, previous: 'owner', accepted: lead, order: 2,
    instruction: 'i'.repeat(80), released: true, scope: 's'.repeat(80), limits: 'l'.repeat(80) };
  const assigned = f.change('instruct', state, move);
  assert.deepEqual(fields(assigned.record.blocks).approval, refs);
  const cleared = f.change('instruct', assigned, { ...move, order: 3, previous: lead,
    instruction: 'approve3', lift: { approve: [...refs].reverse() } });
  assert.equal(cleared.record.hold, null);
  assert.ok(f.change('claim', cleared, { ...decision, order: 3, actor: lead }).claimed);
});

test('確保中に記録だけが欠落しても初回とみなさず、開始印の欠落でも保留する', t => {
  const f = setup(t);
  const held = f.change('claim', f.init, decision);
  f.change('hold', held, { hold: 'user' });
  const file = join(f.dir, 'continuation.json');
  renameSync(file, file + '.saved');
  assert.throws(() => f.run('init', mandate));
  assert.throws(() => f.run('show'));
  renameSync(file + '.saved', file);
  assert.equal(fields(f.run('show').record.claim).id, fields(held.record.claim).id);
  const marker = join(f.dir, 'continuation.started');
  renameSync(marker, marker + '.saved');
  assert.throws(() => f.run('init', mandate));
  assert.throws(() => f.run('show'));
  writeFileSync(marker, '{}');
  assert.throws(() => f.run('show'));
});

test('承認を先に受けても停止を維持し、同時の本人指示でも未回収の確保を維持する', t => {
  const f = setup(t);
  const claimed = f.change('claim', f.init, decision);
  const waiting = f.change('hold', claimed, { hold: 'user', proof: 'stop1' });
  const both = f.change('hold', waiting, { hold: 'approval', proof: 'permission1' });
  const permit = { ...mandate, order: 2, instruction: 'permit2', previous: 'owner',
    accepted: 'owner', released: true, lift: { approve: ['permission1'] } };
  const approved = f.change('instruct', both, permit);
  assert.deepEqual(approved.record.blocks, { user: ['stop1'] });
  const revoked = f.change('hold', approved, { hold: 'revoked', proof: 'revoked1' });
  const restore = { ...permit, order: 3, instruction: 'newgrant', lift: { resume: ['stop1'], reauthorize: ['revoked1'] } };
  assert.throws(() => f.change('instruct', revoked, { ...restore, lift: { resume: ['stop1'], reauthorize: ['wrong'] } }));
  assert.deepEqual(f.run('show').record.blocks, { user: ['stop1'], revoked: ['revoked1'] });
  const clear = f.change('instruct', revoked, restore);
  assert.equal(clear.record.hold, null);
  assert.equal(fields(clear.record.claim).id, f.init.token);
  assert.throws(() => f.change('claim', clear, { ...decision, decision: '2', order: 3 }));
});

test('中断した保存や破損では上書きせず、同じ試行の別台帳にも転用しない', t => {
  const f = setup(t), g = setup(t);
  const file = join(f.dir, 'continuation.json');
  const original = readFileSync(file);
  writeFileSync(join(g.dir, 'continuation.json'), original);
  assert.throws(() => g.run('show'));
  assert.throws(() => f.run('init', mandate));
  writeFileSync(file, '{}');
  assert.throws(() => f.change('claim', f.init, decision));
  renameSync(file, join(f.dir, 'continuation.pending'));
  assert.throws(() => f.run('init', mandate));
});
