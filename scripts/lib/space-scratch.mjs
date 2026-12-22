import { lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { windowsOperation } from './space-windows.mjs';
import { isDeepStrictEqual } from 'node:util';
import { finish } from './work.mjs';
import { digest } from './work-trials.mjs';
import { sha256 } from './target.mjs';
import { fingerprint, identity, requireSpace } from './space-store.mjs';

// 入力本文やパスを受け取らず、予約世代から再生成できる試験用データだけを作る。
function synthetic(generation, size) {
  requireSpace(Number.isSafeInteger(size) && size > 0 && size <= 16 * 1024 ** 2);
  return Buffer.alloc(size, generation + '\n');
}

function verifyEvidence(evidence, work, head) {
  // 終了時点の台帳との照合を済ませてから、ロック下の台帳で終了判定を行う。
  const full = Object.hasOwn(evidence ?? {}, 'work');
  const reference = Object.hasOwn(evidence ?? {}, 'workDigest');
  if (full === reference || (full ? !isDeepStrictEqual(evidence.work, work) : evidence.workDigest !== fingerprint(work)) ||
      !Array.isArray(evidence.findingDispositions) || typeof head !== 'string' ||
      !/^[0-9a-f]{40}$/.test(head) || evidence.reviews?.head !== head ||
      finish({ ...evidence, work }).status !== '技術完了・受け入れ待ち')
    throw Object.assign(new Error('evidence required'), { code: 'EVIDENCE_REQUIRED' });
}

function confirmed(row, { work, trial }, { evidence, confirmation }) {
  requireSpace(!row.active && trial.state === 'completed' && row.scratch?.phase === 'ready' &&
    row.scratch.purpose === 'synthetic-input' && row.scratch.regenerable === true);
  verifyEvidence(evidence, work, confirmation?.head);
  requireSpace(confirmation?.generation === row.generation &&
    ['merged', 'accepted', 'checked', 'unused', 'disposable'].every(key => digest(confirmation[key])));
  const { size, hash } = row.scratch;
  requireSpace(sha256(synthetic(row.generation, size)) === hash);
  return fingerprint([row, evidence, confirmation, fingerprint(work)]);
}

export function manageScratch({ command, root, row, input, context, report, save, host, remeasure }) {
  requireSpace(row.system === 'windows' && identity(root, 'directory').volume === row.volume);
  const name = row.generation + '.sample';
  const file = join(root, name);
  if (command === 'generate') {
    requireSpace(row.active && context.trial.state === 'running' && !row.scratch && input.size <= row.bytes &&
      (context.work.deadline === null || Date.now() < context.work.deadline));
    if (!report.allowed) return report;
    const bytes = synthetic(row.generation, input.size);
    row.scratch = { phase: 'creating', purpose: 'synthetic-input', regenerable: true, name,
      size: bytes.length, hash: sha256(bytes) };
    save();
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
    row.scratch.identity = identity(file, 'file');
    row.scratch.phase = 'ready';
    return { ...report, generated: name, size: bytes.length };
  }
  requireSpace(host.freeBytes !== null);
  const plan = confirmed(row, context, input);
  const scratch = row.scratch;
  requireSpace(name === scratch.name && isDeepStrictEqual(identity(file, 'file'), scratch.identity));
  const target = { generation: row.generation, plan };
  if (command === 'plan') {
    requireSpace(windowsOperation('Inspect', { ...target, store: save() }, root) === true);
    return { plan, name, size: scratch.size, purpose: scratch.purpose };
  }
  requireSpace(command === 'apply' && input.approval === plan);
  // 中断時は同じ承認で再実行しない。検査と削除は同じ排他ハンドルを保持したまま行う。
  scratch.phase = 'deleting';
  scratch.approval = plan;
  const store = save();
  requireSpace(windowsOperation('Remove', { ...target, store }, root) === true && !lstatSync(file, { throwIfNoEntry: false }));
  const after = remeasure();
  scratch.phase = 'removed';
  scratch.freeBefore = host.freeBytes;
  scratch.freeAfter = after.volume === row.volume ? after.freeBytes : null;
  scratch.deltaBytes = scratch.freeAfter === null ? null : scratch.freeAfter - scratch.freeBefore;
  return { removed: name, freeBefore: scratch.freeBefore, freeAfter: scratch.freeAfter, deltaBytes: scratch.deltaBytes };
}
