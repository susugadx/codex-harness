import { lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { windowsOperation } from './space-windows.mjs';
import { isDeepStrictEqual } from 'node:util';
import { finish } from './work.mjs';
import { digest, ledgerRecord } from './work-trials.mjs';
import { sha256 } from './target.mjs';
import { fingerprint, identity, requireSpace, type TrialContext } from './space-store.mjs';
import type { Reservation, ScratchPhase } from './space-book.mjs';
import type { Report, Snapshot } from './space.mjs';

// 保存済み試料は段階だけが検証済み。用途・内容・実体は整理の直前に照合する。
interface Scratch {
  phase: ScratchPhase;
  name?: unknown; purpose?: unknown; regenerable?: unknown;
  size?: unknown; hash?: unknown; identity?: unknown;
  approval?: unknown; freeBefore?: unknown; freeAfter?: unknown; deltaBytes?: unknown;
}
interface Generated {
  phase: 'creating' | 'ready'; purpose: 'synthetic-input'; regenerable: true;
  name: string; size: number; hash: string; identity?: ReturnType<typeof identity>;
}
interface Request {
  size?: unknown; evidence?: unknown; confirmation?: unknown; approval?: unknown;
}
interface Operation {
  command: 'generate' | 'plan' | 'apply';
  root: string; row: Reservation; context: TrialContext; report: Report;
  input: Request; save: () => string; host: Snapshot; remeasure: () => Snapshot;
}

// 入力本文やパスを受け取らず、予約世代から再生成できる試験用データだけを作る。
function synthetic(generation: string, size: unknown) {
  requireSpace(typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= 16 * 1024 ** 2);
  return Buffer.alloc(size, generation + '\n');
}

function verifyEvidence(evidence: unknown, work: TrialContext['work'], head: unknown) {
  // 終了時点の台帳との照合を済ませてから、ロック下の台帳で終了判定を行う。
  const full = Object.hasOwn(evidence ?? {}, 'work');
  const reference = Object.hasOwn(evidence ?? {}, 'workDigest');
  if (!ledgerRecord(evidence) || full === reference ||
      (full ? !isDeepStrictEqual(evidence.work, work) : evidence.workDigest !== fingerprint(work)) ||
      !Array.isArray(evidence.findingDispositions) || typeof head !== 'string' ||
      !/^[0-9a-f]{40}$/.test(head) || !ledgerRecord(evidence.reviews) || evidence.reviews.head !== head ||
      finish({ ...evidence, work }).status !== '技術完了・受け入れ待ち')
    throw Object.assign(new Error('evidence required'), { code: 'EVIDENCE_REQUIRED' });
}

function confirmed(row: Reservation, { work, trial }: TrialContext, { evidence, confirmation }: Request) {
  const scratch: Scratch | undefined = row.scratch || undefined;
  requireSpace(!row.active && trial.state === 'completed' && scratch?.phase === 'ready' &&
    scratch.purpose === 'synthetic-input' && scratch.regenerable === true);
  verifyEvidence(evidence, work, ledgerRecord(confirmation) ? confirmation.head : undefined);
  requireSpace(ledgerRecord(confirmation) && confirmation.generation === row.generation &&
    ['merged', 'accepted', 'checked', 'unused', 'disposable'].every(key => digest(confirmation[key])));
  const { size, hash } = scratch;
  requireSpace(typeof size === 'number' && sha256(synthetic(row.generation, size)) === hash);
  return { scratch, size, purpose: scratch.purpose, plan: fingerprint([row, evidence, confirmation, fingerprint(work)]) };
}

export function manageScratch({ command, root, row, input, context, report, save, host, remeasure }: Operation) {
  requireSpace(row.system === 'windows' && identity(root, 'directory').volume === row.volume);
  const name = row.generation + '.sample';
  const file = join(root, name);
  if (command === 'generate') {
    requireSpace(row.active && context.trial.state === 'running' && !row.scratch && Number(input.size) <= row.bytes &&
      (context.work.deadline === null || Date.now() < Number(context.work.deadline)));
    if (!report.allowed) return report;
    const bytes = synthetic(row.generation, input.size);
    const scratch: Generated = { phase: 'creating', purpose: 'synthetic-input', regenerable: true, name,
      size: bytes.length, hash: sha256(bytes) };
    row.scratch = scratch;
    save();
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
    scratch.identity = identity(file, 'file');
    scratch.phase = 'ready';
    return { ...report, generated: name, size: bytes.length };
  }
  requireSpace(host.freeBytes !== null);
  const { plan, scratch, size, purpose } = confirmed(row, context, input);
  requireSpace(name === scratch.name && isDeepStrictEqual(identity(file, 'file'), scratch.identity));
  const target = { generation: row.generation, plan };
  if (command === 'plan') {
    requireSpace(windowsOperation('Inspect', { ...target, store: save() }, root) === true);
    return { plan, name, size, purpose };
  }
  requireSpace(command === 'apply' && input.approval === plan);
  // 中断時は同じ承認で再実行しない。検査と削除は同じ排他ハンドルを保持したまま行う。
  scratch.phase = 'deleting';
  scratch.approval = plan;
  const store = save();
  requireSpace(windowsOperation('Remove', { ...target, store }, root) === true && !lstatSync(file, { throwIfNoEntry: false }));
  const after = remeasure();
  scratch.phase = 'removed';
  const freeBefore = host.freeBytes;
  const freeAfter = after.volume === row.volume ? after.freeBytes : null;
  const deltaBytes = freeAfter === null ? null : freeAfter - freeBefore;
  Object.assign(scratch, { freeBefore, freeAfter, deltaBytes });
  return { removed: name, freeBefore, freeAfter, deltaBytes };
}
