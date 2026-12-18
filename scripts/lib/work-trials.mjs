// 台帳の予約と終了判定が同じ役、識別子、依存の順序を使う。
export const checks = Object.freeze(['harness-qa', 'harness-reviewer']);
export const writers = Object.freeze(['parent', 'worker']);
export const contributors = Object.freeze([...writers, 'explorer']);
export const contributorsOnly = attempts => attempts.every(a => contributors.includes(a.role));
export const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
export const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const ledgerRecord = work => work !== null && typeof work === 'object' && !Array.isArray(work);

// 旧4経路で扱えた台帳を読み続ける。2経路の原文は計測と同じ開始時刻に結び付ける。
export const validStart = (mode, start) => Number.isSafeInteger(start) &&
  (mode !== 'two-source' || start >= 0);

export const taskKey = (role, task) => role + '/' + task;

export const involved = a => writers.includes(a.role) || a.design === true;

// 予約順の最後を採る。失敗・実行中でも以前の成功に戻さない。
export function latestTrials(attempts) {
  const latest = new Map();
  for (const a of attempts) {
    if (a.role === 'parent' && a.takeover && a.editTree && a.kind === 'fix') {
      const key = taskKey('worker', a.task);
      const prior = latest.get(key);
      if (prior?.id === a.takeover && prior.editTree === a.editTree &&
          ['failed', 'stopped'].includes(prior.state)) latest.delete(key);
    }
    latest.set(taskKey(a.role, a.task), a);
  }
  return latest;
}

// 予約順に辿る。最新の完了済み試行でも、その入力が更新されていれば無効。
export function currentDependencies(attempts, latest, target) {
  const ready = new Set();
  for (const a of attempts) {
    // 別対象の検査を依存元から外し、それを経由する試行も有効にしない。
    if (target && checks.includes(a.role) && a.targetId !== target) continue;
    if (latest.get(taskKey(a.role, a.task)) === a && a.state === 'completed' &&
        a.dependsOn.every(id => ready.has(id))) ready.add(a.id);
  }
  return ready;
}
