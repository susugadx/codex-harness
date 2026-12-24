interface HostMemory {
  availableBytes: number;
  committedBytes: number;
  commitLimitBytes: number;
  pageFileBytes: number;
  pageFileUsedBytes: number;
}

type Reservation = { memoryBytes?: number };

function bytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validMemoryPlan(value: unknown): value is number {
  return bytes(value) && value > 0;
}

// 測定値のうち数値だけを保存する。欠測はページファイルなし（両方 0）と区別する。
function reading(value: unknown): HostMemory | null {
  if (!value || typeof value !== 'object') return null;
  const { availableBytes, committedBytes, commitLimitBytes, pageFileBytes, pageFileUsedBytes }:
    Partial<Record<keyof HostMemory, unknown>> = value;
  if (!bytes(availableBytes) || !bytes(committedBytes) || !bytes(commitLimitBytes) ||
      !bytes(pageFileBytes) || !bytes(pageFileUsedBytes) || pageFileUsedBytes > pageFileBytes ||
      commitLimitBytes === 0 || committedBytes > commitLimitBytes) return null;
  return { availableBytes, committedBytes, commitLimitBytes, pageFileBytes, pageFileUsedBytes };
}

// 他の物理ドライブや WSL でも Windows のメモリは共通。旧予約を 0 とみなさない。
function reserved(others: readonly Reservation[]): number | null {
  let total = 0;
  for (const row of others) {
    if (!validMemoryPlan(row.memoryBytes) || !bytes(total + row.memoryBytes)) return null;
    total += row.memoryBytes;
  }
  return total;
}

export function memoryPressure(value: unknown, others: readonly Reservation[], plannedBytes: number) {
  const sample = reading(value);
  const reservedBytes = reserved(others);
  const summary = { sample, reservedBytes, plannedBytes };
  if (!sample || reservedBytes === null || !bytes(plannedBytes) || !bytes(reservedBytes + plannedBytes))
    return { ...summary, physicalRemainingBytes: null, commitRemainingBytes: null, reason: 'memory-unknown' };

  const demand = reservedBytes + plannedBytes;
  // ページファイルの増減は今回の空きとコミット上限に反映済み。差をさらに引かない。
  const physicalRemainingBytes = sample.availableBytes - demand;
  const commitRemainingBytes = sample.commitLimitBytes - sample.committedBytes - demand;
  const reason = physicalRemainingBytes <= 0 ? 'physical-memory' : commitRemainingBytes <= 0 ? 'commit-limit' : null;
  return { ...summary, physicalRemainingBytes, commitRemainingBytes, reason };
}
