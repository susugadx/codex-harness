type Level = 'normal' | 'suggest' | 'warn' | 'limit' | 'hold' | 'recover';

const bytes = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const GiB = 1024 ** 3;

// 空きが既存予約と今回の予定量を下回る場合も、不足分を報告できるよう負値を保つ。
export function spaceLevel(freeBytes: unknown, reservedBytes: unknown, plannedBytes: unknown) {
  if (!bytes(freeBytes) || !bytes(reservedBytes) || !bytes(plannedBytes) || !Number.isSafeInteger(reservedBytes + plannedBytes)) {
    return { remainingBytes: null, level: 'unknown' as const };
  }
  const remainingBytes = freeBytes - reservedBytes - plannedBytes;
  let level: Level = 'normal';
  if (remainingBytes < 5 * GiB) level = 'recover';
  else if (remainingBytes < 10 * GiB) level = 'hold';
  else if (remainingBytes < 20 * GiB) level = 'limit';
  else if (remainingBytes < 30 * GiB) level = 'warn';
  else if (remainingBytes < 50 * GiB) level = 'suggest';
  return { remainingBytes, level };
}
