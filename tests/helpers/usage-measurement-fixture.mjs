const id = n => n.toString(16).padStart(64, '0');
const c = (input, output, cachedInput = 0, reasoning = 0) => ({ input, cachedInput, output, reasoning });
const event = (n, at, input, output) => ({ id: id(n), at, counts: c(input, output) });
const interval = (n, from, to, before, after, sameGeneration = true) => ({ id: id(n), from, to, before: c(before, 0), after: c(after, 0), sameGeneration });
const run = (rows, options = {}) => ({ started: 0, ended: 100, usage: { source: 'codex-turn', scope: 'exclusive', complete: true, mode: 'events', rows, ...options } });
const cumulativeRun = (started, ended, rows, options) => ({ ...run(rows, { mode: 'cumulative', ...options }), started, ended });

// scope の省略と明示的な undefined は run の既定値への作用が異なる。
const cumulativeWindow = (started, ended) => rows => cumulativeRun(started, ended, rows);
const scopedWindow = (started, ended) => (rows, scope) => cumulativeRun(started, ended, rows, { scope });

const cumulative = (rows, scope = 'exclusive', source = 'codex-counter') =>
  cumulativeRun(100, 180, rows, { source, scope, complete: false });

export { id, c, event, interval, run, cumulativeRun, cumulativeWindow, scopedWindow, cumulative };
