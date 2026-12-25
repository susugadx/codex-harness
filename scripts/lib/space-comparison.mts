import { memoryPressure, validMemoryPlan } from './space-memory.mjs';
import { digest, ledgerRecord, list, validId } from './work-trials.mjs';
import type { Reservation } from './space-book.mjs';
import type { Report } from './space.mjs';

type Peer = Pick<Reservation, 'owner' | 'generation' | 'system' | 'memoryBytes' | 'active' | 'scratch'> &
  { stage?: string };
type Decision = Pick<Report, 'memory' | 'reason'>;
type Observation = {
  observationId: string;
  sample: unknown;
  plannedBytes: number;
  others: readonly Peer[];
  blocker: 'hold' | 'recover' | 'parallel' | 'unknown' | null;
};
export type ReservationComparison = ReturnType<typeof compareReservations>;

function bytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function credit(bounds: unknown, reserved: number): { reflectedMinBytes: number; bytes: number | null } | null | false {
  if (bounds == null) return null;
  if (!ledgerRecord(bounds)) return false;
  const { reflectedMinBytes, additionalMaxBytes } = bounds;
  if ((reflectedMinBytes != null && !bytes(reflectedMinBytes)) ||
      (additionalMaxBytes != null && (!bytes(additionalMaxBytes) || additionalMaxBytes > reserved))) return false;
  if (typeof reflectedMinBytes !== 'number') return null;
  if (typeof additionalMaxBytes !== 'number') return { reflectedMinBytes, bytes: null };
  return { reflectedMinBytes, bytes: Math.min(reflectedMinBytes, reserved - additionalMaxBytes) };
}

// 架空の同時観測を再生する。重複・矛盾・予約超過では、別の行の補正で不足を隠さない。
function replay({ observationId, others }: Observation, current: ReturnType<typeof memoryPressure>, evidence: unknown) {
  if (!current.sample || current.reservedBytes === null || !validMemoryPlan(current.plannedBytes) ||
      !validId(observationId) || !list(evidence)) return null;
  const owners = new Set<string>();
  const peers = new Map<string, Peer>();
  for (const peer of others) {
    if (peer.active !== true || !digest(peer.owner) || !digest(peer.generation) ||
        owners.has(peer.owner) || peers.has(peer.generation)) return null;
    owners.add(peer.owner);
    peers.set(peer.generation, peer);
  }
  const allocations = new Set<string>();
  let unused = 0, running = 0, physicalCreditBytes = 0, commitCreditBytes = 0, reflectedCommit = 0;
  for (const item of evidence) {
    if (!ledgerRecord(item) || item.observationId !== observationId || !digest(item.generation)) return null;
    const peer = peers.get(item.generation);
    if (!peer || item.owner !== peer.owner || !validId(peer.stage) || item.stage !== peer.stage ||
        !validMemoryPlan(peer.memoryBytes) || item.memoryBytes !== peer.memoryBytes ||
        (peer.scratch && peer.scratch.phase !== 'ready')) return null;
    peers.delete(item.generation);
    // 排他的な割当を申告した行は、他の行との重複を検査できることが前提。
    const exclusive = item.source === 'exclusive-windows';
    if (exclusive && (item.state !== 'running' || peer.system !== 'windows' || item.allocation == null)) return null;
    if (item.allocation != null) {
      if (!validId(item.allocation) || allocations.has(item.allocation)) return null;
      allocations.add(item.allocation);
    }
    const physical = credit(item.physical, peer.memoryBytes);
    const commit = credit(item.commit, peer.memoryBytes);
    // 反映量が欠測でも追加需要の超過や割当の重複は検出する。欠測行は全額を残す。
    if (physical === false || commit === false) return null;
    if (item.state === 'unused') {
      if (item.allocation != null || item.physical != null || item.commit != null) return null;
      unused++;
      continue;
    }
    if (item.state !== 'running') return null;
    running++;
    if (commit && commit.reflectedMinBytes > current.sample.committedBytes) return null;
    if (!exclusive || !commit) continue;
    // 補正の可否にかかわらず、判明した排他的なコミット下限は合計に含める。
    reflectedCommit += commit.reflectedMinBytes;
    if (reflectedCommit > current.sample.committedBytes) return null;
    if (physical?.bytes == null || commit.bytes === null) continue;
    physicalCreditBytes += physical.bytes;
    commitCreditBytes += commit.bytes;
  }
  return { unused, running, unknown: peers.size, physicalCreditBytes, commitCreditBytes };
}

// 現行判定と同じ入力だけを使う。実機の予約簿には稼働・帰属の証拠がない。
export function compareReservations(decision: Decision, others: readonly Peer[]) {
  return comparison(decision, others, false, null);
}

// 模擬でも現行判定と補正候補を一つの観測から計算し、別の予約一覧を受け取らない。
export function simulateReservations(observation: Observation, evidence: unknown) {
  const { sample, others, plannedBytes, blocker } = observation;
  const memory = memoryPressure(sample, others, plannedBytes);
  const reason = blocker ?? memory.reason;
  const attribution = blocker === null ? replay(observation, memory, evidence) : null;
  return comparison({ memory, reason }, others, true, attribution);
}

function comparison({ memory, reason }: Decision, others: readonly Peer[], simulated: boolean,
  attribution: ReturnType<typeof replay>) {
  const counts = attribution ?? { unused: 0, running: 0, unknown: others.length,
    physicalCreditBytes: 0, commitCreditBytes: 0 };
  const physical = memory?.physicalRemainingBytes ?? null;
  const commit = memory?.commitRemainingBytes ?? null;
  const candidatePhysicalBytes = physical === null ? null : physical + counts.physicalCreditBytes;
  const candidateCommitBytes = commit === null ? null : commit + counts.commitCreditBytes;
  // ディスク・並列の保留が優先。メモリ不明、差引後ゼロでも短縮候補にしない。
  const candidateOnly = attribution !== null && (reason === 'physical-memory' || reason === 'commit-limit') &&
    reason === memory?.reason && candidatePhysicalBytes !== null && candidatePhysicalBytes > 0 &&
    candidateCommitBytes !== null && candidateCommitBytes > 0;
  return {
    simulated, ...counts, currentReason: reason, reservedBytes: memory?.reservedBytes ?? null,
    plannedBytes: memory?.plannedBytes ?? null, physicalRemainingBytes: physical, commitRemainingBytes: commit,
    candidatePhysicalBytes, candidateCommitBytes, candidateOnly,
  };
}
