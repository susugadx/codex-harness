import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { activeEdit } from './edit-evidence.mjs';
import { reviewModeOf } from './work.mjs';
import { sha256, sortedJsonHash, unlinkedPath, worktreeIdentity } from './target.mjs';
import { digest, latestTrials, ledgerRecord, taskKey, validId, validStart, validTrialState } from './work-trials.mjs';

function requireValue(ok) {
  if (!ok) throw new Error('unverified continuation');
}

const hash = value => sha256(JSON.stringify(value));
const holds = ['interrupted', 'design', 'approval', 'user', 'revoked'];
const releases = { approve: 'approval', resume: 'user', reauthorize: 'revoked' };
const priority = record => holds.findLast(key => record.blocks[key]) ?? null;

// 優先順位は表示にだけ使い、同じ種類の別件も一つずつ照合する。
function addBlock(blocks, kind, proof) {
  requireValue(holds.includes(kind));
  const refs = blocks[kind] ?? [];
  if (refs.includes(proof)) return blocks;
  const next = { ...blocks, [kind]: [...refs, proof] };
  requireValue(Buffer.byteLength(JSON.stringify(next)) <= 4096);
  return next;
}

function liftBlocks(blocks, lift) {
  requireValue(lift && typeof lift === 'object' && !Array.isArray(lift) && Object.keys(lift).length);
  const next = { ...blocks };
  for (const [action, refs] of Object.entries(lift)) {
    requireValue(Object.hasOwn(releases, action) && Array.isArray(refs) && refs.length);
    const kind = releases[action];
    const remaining = new Set(blocks[kind]);
    for (const ref of refs) requireValue(validId(ref) && remaining.delete(ref));
    if (remaining.size) next[kind] = [...remaining];
    else delete next[kind];
  }
  return next;
}

function readFile(path, limit) {
  const before = lstatSync(path, { bigint: true });
  const same = stat => stat.isFile() && stat.nlink === 1n && stat.ino === before.ino && stat.dev === before.dev &&
    stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
  requireValue(same(before) && before.ino !== 0n && before.size <= BigInt(limit));
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    requireValue(same(fstatSync(fd, { bigint: true })));
    const data = Buffer.alloc(Number(before.size));
    let used = 0;
    while (used < data.length) {
      const count = readSync(fd, data, used, data.length - used);
      requireValue(count > 0);
      used += count;
    }
    requireValue(same(fstatSync(fd, { bigint: true })) && same(lstatSync(path, { bigint: true })));
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } finally { closeSync(fd); }
}

function authority(input) {
  const { lead, order, instruction, scope, limits } = input;
  requireValue([lead, instruction, scope, limits].every(validId) && Number.isSafeInteger(order) && order > 0);
  return { lead, order, instruction, scope, limits };
}

function selected(work, tree, id, agent) {
  const matches = work.attempts.filter(a => a.id === id);
  const a = matches[0];
  requireValue(matches.length === 1 && validId(id) && validId(agent) && a.agent === agent &&
    a.editTree === tree && ['parent', 'worker'].includes(a.role) && validId(a.task) &&
    validTrialState(a.state) && Number.isSafeInteger(a.started) && a.started >= work.start &&
    (a.state === 'running' ? !Object.hasOwn(a, 'ended') : Number.isSafeInteger(a.ended) && a.ended >= a.started));
  return a;
}

// 状態と回収結果が変わっても同じ試行を参照する。
function trialSource({ state, ended, changes, ...source }) {
  return source;
}

function matchesSource(saved, trial) {
  const source = trialSource(trial);
  // 旧記録は現在のキー順でも照合する。保存時の順序を推測しない。
  return saved === sortedJsonHash(source) || saved === hash(source);
}

function bind(record, trial) {
  return { ...record, attempt: trial.id, agent: trial.agent, source: sortedJsonHash(trialSource(trial)), progress: null,
    updated: Math.max(record.updated, trial.started) };
}

function checkWriter(root, work, trial) {
  const { id, agent, role, checkout, writes } = trial;
  activeEdit(work, { workId: work.workId, root, id, agent, role, checkout, paths: writes }, Date.now());
}

// 同名でも役が違えば別の仕事。台帳上で worker の枠を引き取った親だけを追う。
function successor(attempts, trial, target) {
  if (trial.task !== target.task) return false;
  let current = trial;
  for (let i = attempts.indexOf(trial) + 1; i < attempts.length; i++) {
    const next = attempts[i];
    if (next.task !== trial.task) continue;
    if (next.role === current.role) current = next;
    else if (current.role === 'worker' && next.takeover === current.id &&
      !latestTrials([current, next]).has(taskKey('worker', trial.task))) current = next;
    if (next === target) return current === target;
  }
  return false;
}

function change(command, input, context) {
  const { root, tree, work, trial, record, token, dashboard } = context;
  const { actor, proof, next } = input;
  requireValue(input.token === token || (command === 'hold' && input.token === context.holdToken));
  requireValue(validId(proof) && validId(next));
  requireValue(command === 'instruct' ? actor === input.lead && input.previous === record.lead : actor === record.lead);
  const now = Date.now();
  const updated = { ...record, revision: record.revision + 1, proof, next, updated: Math.max(now, record.updated) };
  requireValue(Number.isSafeInteger(updated.revision));
  if (command === 'hold') return { ...updated, blocks: addBlock(record.blocks, input.hold, proof) };
  if (command === 'assess') {
    const { design, ...blocks } = record.blocks;
    requireValue(input.order === record.order && validId(input.assessment) && design &&
      Array.isArray(input.design) && input.design.length === design.length &&
      design.every(ref => input.design.includes(ref)));
    return { ...updated, blocks, assessment: input.assessment };
  }
  if (command === 'resolve') {
    // 受信の有無だけでは書き込み終了を証明できない。
    requireValue(record.claim && input.claim === record.claim.id && input.idle === true &&
      ['not-sent', 'finished'].includes(input.outcome));
    return { ...updated, claim: null };
  }
  if (command === 'progress') {
    requireValue(!Object.keys(record.blocks).length && trial.state === 'running' && now >= record.updated &&
      proof !== record.proof && proof !== record.progress?.proof);
    return { ...updated, progress: { at: now, proof } };
  }
  if (command === 'instruct') {
    const fresh = authority(input);
    requireValue(fresh.order > record.order && fresh.instruction !== record.instruction &&
      input.explicit === true && input.released === true && input.accepted === fresh.lead);
    // 統括の交代だけでは本人の停止も、未回収の送信も消えない。
    if (input.lift === undefined) return { ...updated, ...fresh };
    return { ...updated, ...fresh, blocks: liftBlocks(record.blocks, input.lift) };
  }
  requireValue(!record.claim && !Object.values(releases).some(key => record.blocks[key]) && !dashboard);
  if (command === 'follow') {
    requireValue(trial.state !== 'running' && input.idle === true);
    const target = selected(work, tree, input.newAttempt, input.newAgent);
    requireValue(successor(work.attempts, trial, target));
    checkWriter(root, work, target);
    return bind(updated, target);
  }
  // 判断番号は未送達を含めて仕事全体で消費し、回収や担当の変更でも戻さない。
  const nextDecision = Number(record.decision ?? 0) + 1;
  requireValue(command === 'claim' && input.idle === true && input.authorized === true &&
    input.order === record.order && Number.isSafeInteger(nextDecision) && input.decision === String(nextDecision) &&
    (work.deadline === null || Date.now() < work.deadline));
  // 判断の根拠と相談要否は仕事記録に残し、ここでは参照先だけを扱う。
  if (record.blocks.design || input.assessment !== undefined) requireValue(validId(input.assessment));
  checkWriter(root, work, trial);
  return { ...updated, blocks: {}, decision: input.decision, assessment: input.assessment ?? record.assessment ?? null,
    claim: { id: token, attempt: trial.id, agent: trial.agent } };
}

function readDisplay(display) {
  try {
    if (!lstatSync(display, { throwIfNoEntry: false })) return { hold: null, version: null };
    const current = readFile(display, 2 * 1024 ** 2);
    requireValue(Number.isSafeInteger(current.reviewRound) && current.reviewRound > 0 &&
      digest(current.targetId) && (current.head === null ||
        (typeof current.head === 'string' && /^[a-f0-9]{40}$/.test(current.head))) &&
      (current.hold == null || ['user', 'design', 'approval'].includes(current.hold)));
    return { hold: current.hold ?? null, version: hash(current) };
  } catch { return { hold: 'unknown', version: 'unknown' }; }
}

function save(record, pending, path) {
  const output = JSON.stringify({ record, checksum: hash(record) });
  requireValue(Buffer.byteLength(output) <= 8192);
  writeFileSync(pending, output, { flag: 'wx', flush: true, mode: 0o600 });
  renameSync(pending, path);
}

function view(record, trial, display, work, claimed) {
  const now = Date.now();
  const age = now - (record.progress?.at ?? trial.started);
  const holdToken = hash([record, work]);
  const token = hash([holdToken, display.version]);
  const hold = priority(record);
  return { claimed, token, holdToken, record: { ...record, hold, holdRef: record.blocks[hold]?.[0] },
    task: trial.task, role: trial.role, state: trial.state, dashboard: display.hold,
    stalled: trial.state === 'running' && (now < record.updated || age >= record.stallMs) };
}

// 一仕事の親だけが選択した試行を追う。通知を読んだだけでは判断も再開も進めない。
export function resume(command, directory, root, input) {
  const dir = unlinkedPath(directory, { kind: 'directory' });
  const tree = worktreeIdentity(root).id;
  const lock = join(dir, 'parent.lock');
  const fd = openSync(lock, 'wx', 0o600);
  try {
    const path = join(dir, 'continuation.json'), pending = join(dir, 'continuation.pending');
    const display = join(dir, 'dashboard-current.json');
    requireValue(!lstatSync(pending, { throwIfNoEntry: false }));
    const work = readFile(join(dir, 'work.json'), 8 * 1024 ** 2);
    requireValue(ledgerRecord(work));
    const mode = reviewModeOf(work);
    requireValue(mode && validId(input.workId) && input.workId === work.workId &&
      input.start === work.start && validStart(mode, work.start));
    const saved = command === 'init' ? null : readFile(path, 8192);
    const lookup = command === 'show' && !Object.hasOwn(input, 'attempt') && !Object.hasOwn(input, 'agent');
    const key = lookup ? saved.record : input;
    let trial = selected(work, tree, key.attempt, key.agent);
    const location = lstatSync(dir, { bigint: true });
    const binding = hash([String(location.dev), String(location.ino), String(location.birthtimeNs),
      tree, work.workId, work.start, mode, work.editBase, work.editRef]);
    const dashboard = readDisplay(display);
    const marker = join(dir, 'continuation.started');
    let record;
    if (command === 'init') {
      requireValue(!lstatSync(path, { throwIfNoEntry: false }) && input.explicit === true &&
        input.actor === input.lead && validId(input.next) &&
        Number.isSafeInteger(input.stallMs) && input.stallMs > 0);
      record = bind({ binding, ...authority(input), revision: 1, updated: Date.now(),
        next: input.next, stallMs: input.stallMs, blocks: {}, claim: null }, trial);
      // 開始印だけ残った中断も初期化済みとして扱う。
      writeFileSync(marker, JSON.stringify(binding), { flag: 'wx', flush: true, mode: 0o600 });
    } else {
      requireValue(readFile(marker, 128) === binding);
      record = saved.record;
      requireValue(saved.checksum === hash(record) && record.binding === binding &&
        matchesSource(record.source, trial) && record.attempt === trial.id && record.agent === trial.agent);
      const current = view(record, trial, dashboard, work, false);
      if (command === 'show') return current;
      record = change(command, input, { root, tree, work, trial, record, token: current.token,
        holdToken: current.holdToken, dashboard: dashboard.hold });
      trial = selected(work, tree, record.attempt, record.agent);
    }
    // 手動の表示更新は親の排他外。確保と追跡先変更だけが表示の確認を必要とする。
    const guarded = command === 'claim' || command === 'follow';
    const unchanged = () => readDisplay(display).version === dashboard.version &&
      (work.deadline === null || Date.now() < work.deadline);
    if (guarded) requireValue(unchanged());
    save(record, pending, path);
    if (guarded && !unchanged()) {
      // 送達不明の確保は残す。追跡先は排他中に旧割当を維持し、古い入力は失効させる。
      if (command === 'follow') save({ ...saved.record, revision: record.revision }, pending, path);
      throw new Error('unverified continuation');
    }
    return view(record, trial, dashboard, work, command === 'claim');
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}
