import type { Counts } from '../../scripts/lib/usage-measurement.mjs';

type Count = number | null;
export type Scope = 'exclusive' | 'inclusive' | 'unknown';
export type Source = 'codex-turn' | 'codex-counter' | 'approved-record';
export interface Options {
  mode?: 'events' | 'cumulative' | 'invalid';
  scope?: Scope | 'typo';
  source?: Source | 'typo' | 'invalid' | 'untrusted' | 'unapproved';
  complete?: boolean;
  completeThrough?: Count;
}

// 意図的な欠落と破損は試験側の行で表す。通常の生成関数は数値または欠測だけを受け取る。
type Sample = Partial<Counts> | { input: string; output?: number } | { input: number; output: string };
export interface Row {
  id: string;
  at?: Count | string;
  counts?: Sample | null;
  from?: Count | string;
  to?: Count | string;
  before?: Sample | null;
  after?: Sample | null;
  sameGeneration?: boolean | string;
  counterGeneration?: string | null;
}

const id = (n: number) => n.toString(16).padStart(64, '0');
const c = (input: Count, output: Count, cachedInput: Count = 0, reasoning: Count = 0): Counts =>
  ({ input, cachedInput, output, reasoning });
const event = (n: number, at: number, input: Count, output: Count) => ({ id: id(n), at, counts: c(input, output) });
const interval = <F extends Count, T extends Count>(n: number, from: F, to: T, before: Count, after: Count, sameGeneration = true) =>
  ({ id: id(n), from, to, before: c(before, 0), after: c(after, 0), sameGeneration });
const run = (rows: Row[], options: Options = {}) => ({ started: 0, ended: 100, usage: {
  source: 'codex-turn', scope: 'exclusive', complete: true, mode: 'events', rows, ...options,
} });
const cumulativeRun = (started: number, ended: Count, rows: Row[], options?: Options) =>
  ({ ...run(rows, { mode: 'cumulative', ...options }), started, ended });

// scope の省略と明示的な undefined は run の既定値への作用が異なる。
const cumulativeWindow = (started: number, ended: Count) => (rows: Row[]) => cumulativeRun(started, ended, rows);
const scopedWindow = (started: number, ended: Count) => (rows: Row[], scope: Scope | undefined) => cumulativeRun(started, ended, rows, { scope });

const cumulative = (rows: Row[], scope: Scope = 'exclusive', source: Source = 'codex-counter') =>
  cumulativeRun(100, 180, rows, { source, scope, complete: false });

export { id, c, event, interval, run, cumulativeRun, cumulativeWindow, scopedWindow, cumulative };
