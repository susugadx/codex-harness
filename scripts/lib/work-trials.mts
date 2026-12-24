// 台帳の予約と終了判定が同じ役、識別子、依存の順序を使う。
export const checks = Object.freeze(['harness-qa', 'harness-reviewer'] as const);
export const writers = Object.freeze(['parent', 'worker'] as const);
export const contributors = Object.freeze([...writers, 'explorer'] as const);
const reviewRoles = Object.freeze([...contributors, ...checks]);

export type ReviewMode = 'two-source' | 'four-source';
export type Contributor = typeof contributors[number];
export type CheckRole = typeof checks[number];
export type TrialRole = typeof reviewRoles[number];
export type TrialKind = 'initial' | 'fix' | 'infra-retry';
export type TerminalState = 'completed' | 'failed' | 'stopped';
export type TrialState = 'running' | TerminalState;

// 役と作業名で照合できても、依存や状態が読めるとは限らない。
// 台帳全体を検証済みと扱わず、この判断に必要な項目だけを受け取る。
export interface ReviewTrial {
  role: string;
  task: string;
  id?: unknown;
  targetId?: unknown;
  dependsOn?: unknown;
  kind?: unknown;
  state?: unknown;
  editTree?: unknown;
  takeover?: unknown;
}

export interface KeyedTrial extends ReviewTrial {
  role: TrialRole;
  id: string;
}

// 旧保存行では書込欄の長さで分岐し、実際のパス照合時に配列を必要とする。
export function hasWrites(writes: unknown) {
  if (writes === null || writes === undefined) throw new TypeError("Cannot read properties of " + writes + " (reading 'length')");
  if (typeof writes === 'string') return !!writes.length;
  return typeof writes === 'object' && 'length' in writes && !!writes.length;
}

// 作業名のある試行だけが予約順の照合に使える。役の採否は方式ごとに別に判定する。
export interface SavedTrial extends ReviewTrial {
  writes?: unknown; checkout?: unknown; startsClean?: unknown;
  changes?: unknown; agent?: unknown; design?: unknown; started?: unknown;
  ended?: unknown; progress?: unknown;
}

export const list = (value: unknown): value is unknown[] => Array.isArray(value);

export function namedTrials(rows: unknown): asserts rows is SavedTrial[] {
  if (!list(rows)) throw new Error('invalid ledger continuation');
  for (const value of rows) {
    if (!ledgerRecord(value)) throw new Error('invalid trial task');
    taskKey(value.role, value.task);
  }
}

// 省略された観測用データには作業名も依存列もないため、依存判定には渡せない。
export interface DependencyTrial extends KeyedTrial {
  state: TrialState;
  dependsOn: readonly string[];
  targetId?: string;
  kind?: TrialKind;
  editTree?: string;
  takeover?: string;
}

function rolesFor(mode: unknown): readonly TrialRole[] | null {
  if (mode === 'two-source') return contributors;
  if (mode === 'four-source') return reviewRoles;
  return null;
}

export function ledgerRoles(mode: 'two-source'): Contributor[];
export function ledgerRoles(mode: ReviewMode): TrialRole[];
export function ledgerRoles(mode: ReviewMode): TrialRole[] {
  const roles = rolesFor(mode);
  if (!roles) throw new Error('invalid review mode');
  return [...roles];
}

export function validTrialRole(mode: 'two-source', role: unknown): role is Contributor;
export function validTrialRole(mode: unknown, role: unknown): role is TrialRole;
export function validTrialRole(mode: unknown, role: unknown) {
  return rolesFor(mode)?.some(name => name === role) === true;
}
export const validTrialKind = (value: unknown): value is TrialKind =>
  value === 'initial' || value === 'fix' || value === 'infra-retry';
export const terminalTrialState = (value: unknown): value is TerminalState =>
  value === 'completed' || value === 'failed' || value === 'stopped';
export const validTrialState = (value: unknown): value is TrialState =>
  value === 'running' || terminalTrialState(value);
export const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
export const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const ledgerRecord = (work: unknown): work is Record<string, unknown> =>
  work !== null && typeof work === 'object' && !Array.isArray(work);

// 旧4経路で扱えた台帳を読み続ける。2経路の原文は計測と同じ開始時刻に結び付ける。
export const validStart = (mode: unknown, start: unknown): start is number =>
  typeof start === 'number' && Number.isSafeInteger(start) &&
  (mode !== 'two-source' || start >= 0);

// 省略時の役名補完は新規予約だけ。保存された値を暗黙に文字列化しない。
export function taskKey(role: unknown, task: unknown) {
  if (!validId(role) || !validId(task)) throw new Error('invalid trial task');
  return role + '/' + task;
}

export const involved = (a: { role?: unknown; design?: unknown }) =>
  writers.some(role => role === a.role) || a.design === true;

// 予約順の最後を採る。失敗・実行中でも以前の成功に戻さない。
export function latestTrials<T extends ReviewTrial>(attempts: readonly T[]) {
  const latest = new Map<string, T>();
  for (const a of attempts) {
    if (a.role === 'parent' && a.takeover && a.editTree && a.kind === 'fix') {
      const key = taskKey('worker', a.task);
      const prior = latest.get(key);
      if (prior && prior.id === a.takeover && prior.editTree === a.editTree &&
          (prior.state === 'failed' || prior.state === 'stopped')) latest.delete(key);
    }
    latest.set(taskKey(a.role, a.task), a);
  }
  return latest;
}

// 保存された依存の欠落と空配列を区別し、配列の空きも未確認とする。
export function dependenciesReady(dependencies: unknown, ready: ReadonlySet<unknown>) {
  if (!list(dependencies)) return false;
  for (const id of dependencies) if (!ready.has(id)) return false;
  return true;
}

// 予約順に辿る。最新の完了済み試行でも、その入力が更新されていれば無効。
export function currentDependencies<T extends DependencyTrial>(
  attempts: readonly T[], latest: ReadonlyMap<string, T>, target?: string | symbol | null,
): Set<string>;
// 所見の帰属では ID や依存が壊れた行も予約順に含める。ID は検証済みと扱わない。
export function currentDependencies<T extends ReviewTrial>(
  attempts: readonly T[], latest: ReadonlyMap<string, T>, target?: unknown,
): Set<unknown>;
export function currentDependencies<Id, T extends ReviewTrial & { id?: Id }>(
  attempts: readonly T[], latest: ReadonlyMap<string, T>, target?: unknown,
) {
  const ready = new Set<Id | undefined>();
  for (const a of attempts) {
    // 別対象の検査を依存元から外し、それを経由する試行も有効にしない。
    if (target && checks.some(role => role === a.role) && a.targetId !== target) continue;
    if (latest.get(taskKey(a.role, a.task)) === a && a.state === 'completed' &&
        dependenciesReady(a.dependsOn, ready)) ready.add(a.id);
  }
  return ready;
}
