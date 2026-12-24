const fields = ['input', 'cachedInput', 'output', 'reasoning'] as const;
const counterPairs = [['input', 'cachedInput'], ['output', 'reasoning']] as const;
type Field = typeof fields[number];
type Count = number | null;
export type Counts = Record<Field, Count>;
type Totals = Counts & { total: Count };
export type Period = { start: number; end: number };
export type Cutoffs = readonly (number | null)[];
type Issue = 'reset' | 'invalid_delta';
type Reason = Issue | 'invalid_run' | 'invalid_usage' | 'non_exclusive' | 'incomplete' | 'open_run'
  | 'zero_duration' | 'missing_coverage' | 'invalid_coverage' | 'incomplete_coverage'
  | 'invalid_row' | 'outside_run' | 'outside_coverage' | 'conflicting_id' | 'discontinuity'
  | 'overlap' | 'boundary' | 'gap' | 'missing_counts' | 'overflow';
export interface Measurement {
  observed: Totals | null;
  total: Totals | null;
  reasons: Reason[];
  events: number;
  originIds: string[];
}

// 時刻や計数が壊れた写しも、原IDの照合対象に含める。
type RawCounts = Partial<Record<Field, unknown>>;
interface RawRow {
  id?: unknown;
  at?: unknown;
  counts?: unknown;
  from?: unknown;
  to?: unknown;
  before?: unknown;
  after?: unknown;
  sameGeneration?: unknown;
  counterGeneration?: unknown;
}
interface RawMetadata {
  mode?: string | null;
  source?: string | null;
  scope?: string | null;
  complete?: boolean;
  completeThrough?: number | null;
}
export interface UsageRun {
  started: unknown;
  ended: unknown;
  usage?: (RawMetadata & { rows?: readonly unknown[] | null }) | null;
}

interface Assessment {
  counts: Counts;
  issue: Issue | null;
  outsideRun: boolean;
  outsideCoverage: boolean;
}
type EventRow = { id: string; at: number; counts: Counts };
type IntervalRow = {
  id: string; from: number; to: number; before: Counts; after: Counts;
  sameGeneration: boolean; generation: string | null;
};
type Row = (EventRow | IntervalRow) & { assessment?: Assessment };
type Evidence = Row | { id: string; pointAt: number; values: Counts };
type Side = 'start' | 'end';
type Reading = { valid: boolean; values: Counts; key?: string | null };
type Endpoint = Reading & { id: string; at: number; side: Side };
type LocalReading = Reading & {
  at: number; side: Side; point: boolean; reset: boolean; id?: string; whole?: boolean;
};
type AnchorEntry = LocalReading & {
  id: string; owner: Owner; conflict: boolean; disputed: boolean; partial: boolean;
};
type Anchor = { entries: AnchorEntry[]; keys: Set<string> };
type LocalReadings = Set<LocalReading> & { summary?: Map<string, Reading> };
type StreamReading = Reading | { valid: false; values?: undefined };
type Stream = { intervals: Interval[]; points: Map<number, Set<StreamReading>> };

type Copy = { id: string | null; origin?: Origin; evidence: Evidence | null } & (
  { row: (Row & EventRow) | null; from?: never; to?: never; sameGeneration?: never } | {
    row: (Row & IntervalRow) | null; from: Count; to: Count; sameGeneration: boolean | null | undefined;
    generation: string | null; endpoints: Endpoint[]; point: boolean; inRun: boolean;
    positioned: boolean; coverageEligible: boolean;
  }
);
interface Origin {
  row: Evidence | null;
  signature: string | null;
  copies: { owner: Owner | null; copy: Copy }[];
  indexes: Set<number>;
  keys: Set<string>;
  readings: Set<string | null>;
  conflict: boolean;
  position?: string;
  misplaced?: boolean;
  completed?: Row;
  assignable?: boolean;
}
interface Coverage {
  id: string | null; from: Count; to: Count; sameGeneration: boolean | null | undefined;
  origin?: Origin; keys: Set<string>;
}
type Span = Period & { id: string | null };
type Interval = Period & { id: string; key?: string | null };
type Claim = Period & { id: string; owner: Owner; generation: string | null; tagged: boolean };
type Group = { possible: boolean; claims: Claim[] };
interface Owner {
  run: { started: number; ended: number | null };
  usage: {
    mode: 'events' | 'cumulative' | null;
    scope: 'exclusive' | 'inclusive' | 'unknown' | null;
    complete: boolean | undefined;
    completeThrough: Count | undefined;
  };
  validMetadata: boolean;
  valid: boolean;
  hasRows: boolean;
  copies: Copy[];
  canonical: Set<Row>;
  variants: Row[];
  badIds: Set<string>;
  reasons: Reason[];
  coverage?: Coverage[];
  local: Map<number, LocalReadings>;
  breaks: Set<number>;
  intervals: Interval[];
  resets: Period[];
  rowValidity: Map<string, boolean>;
}
type ReportWindow = Period & {
  r: Measurement; active: boolean; instant: boolean; badIds: Set<string>;
};

// 先行段階で必ず登録された内部データだけに使う。
function registered<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('missing measurement state');
  return value;
}

const sources = new Set(['codex-turn', 'codex-counter', 'approved-record']);
const time = (n: unknown): n is number => Number.isSafeInteger(n);
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : null;
const blank = (): Counts => ({ input: null, cachedInput: null, output: null, reasoning: null });
const zero = (): Totals => ({ input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0 });
const result = (): Measurement => ({ observed: zero(), total: null, reasons: [], events: 0, originIds: [] });
const reason = (r: { reasons: Reason[] }, code: Reason) => { if (!r.reasons.includes(code)) r.reasons.push(code); };

function snapshot(raw: unknown) {
  const values = blank(), invalid = new Set<Field>();
  const object = raw == null || typeof raw === 'object';
  const supplied: RawCounts | null = raw && typeof raw === 'object' ? raw : null;
  for (const field of fields) {
    const value = supplied?.[field];
    if (object && value == null) values[field] = null;
    else if (object && time(value) && value >= 0) values[field] = value;
    else {
      values[field] = null;
      invalid.add(field);
    }
  }
  const valid = !invalid.size && validCounterPair(values.input, values.cachedInput) &&
    validCounterPair(values.output, values.reasoning);
  return { values, invalid, valid };
}

const hasReading = (reading: ReturnType<typeof snapshot>) => fields.some(field => reading.values[field] !== null);

function validCounterPair(total: Count, inner: Count) {
  return total === null || inner === null || inner <= total;
}

// Parse a copy once. Its coordinates, readings at known endpoints and a
// usable increment are independent facts with different evidence requirements.
function readCopy(raw: RawRow | null, mode: RawMetadata['mode'], owner: Owner | null): Copy {
  const id = digest(raw?.id);
  if (mode !== 'cumulative') {
    let row = null;
    if (mode === 'events' && id && raw && time(raw.at) && raw.counts && typeof raw.counts === 'object') {
      const reading = snapshot(raw.counts);
      if (reading.valid) row = { id, at: raw.at, counts: reading.values };
    }
    return { id, row, evidence: row };
  }

  const from = time(raw?.from) ? raw.from : null, to = time(raw?.to) ? raw.to : null;
  const generation = digest(raw?.counterGeneration);
  const sameGeneration = raw?.sameGeneration === undefined || typeof raw.sameGeneration === 'boolean' ? raw?.sameGeneration : null;
  const generationValid = raw?.counterGeneration == null || generation !== null;
  const valid = id && generationValid && sameGeneration !== null;
  const before = snapshot(raw?.before), after = snapshot(raw?.after);
  const opposite = raw?.from != null ? after : before;
  const pointShape = (raw?.from != null) !== (raw?.to != null) && sameGeneration !== true &&
    !hasReading(opposite) && !opposite.invalid.size;
  const reported = raw?.from != null || raw?.to != null || typeof sameGeneration === 'boolean' ||
    hasReading(before) || hasReading(after) || before.invalid.size || after.invalid.size;
  const interval = from !== null && to !== null && from < to;
  const pointAt = from ?? to;
  const point = pointShape && pointAt !== null;
  const endpoints: Endpoint[] = [];
  let positioned = false;
  if (valid && owner && (interval || from === null || to === null)) {
    for (const [at, reading, side] of [[from, before, 'start'], [to, after, 'end']] as const) {
      if (at === null || at < owner.run.started || at > (owner.run.ended ?? Infinity)) continue;
      positioned = true;
      if (reading.invalid.size || !hasReading(reading)) continue;
      endpoints.push({ at, side, id, ...reading });
    }
  }
  const inRun = owner !== null && interval && from >= owner.run.started && to <= (owner.run.ended ?? Infinity);
  const row = valid && interval && sameGeneration !== undefined && before.valid && after.valid
    ? { id, from, to, before: before.values, after: after.values, sameGeneration, generation } : null;
  const reading = from !== null ? before : after;
  const evidence = valid && point && reading.valid
    ? { id, pointAt, values: reading.values } : row;
  return { id, from, to, generation, sameGeneration, row, evidence, endpoints, point, inRun,
    positioned, coverageEligible: Boolean(reported && generationValid && !pointShape) };
}

function completeReadings(row: Evidence | null): Counts[] {
  const complete = (counts: Counts) => counts.input !== null && counts.output !== null;
  if (row && 'counts' in row && complete(row.counts)) return [row.counts];
  if (row && 'sameGeneration' in row && row.sameGeneration && complete(row.before) && complete(row.after)) {
    return [row.before, row.after];
  }
  return [];
}

function originSignature(mode: RawMetadata['mode'], row: Evidence | null) {
  if (!row) return null;
  const readings = completeReadings(row);
  if (readings.length && !('pointAt' in row)) {
    // Optional subcounts can supplement the same complete event or continuous
    // interval. Both primary counters must already agree at each reported end.
    return JSON.stringify([mode, row.id, 'at' in row ? row.at : row.from, 'to' in row ? row.to : undefined,
      ...readings.flatMap(values => [values.input, values.output])]);
  }
  return JSON.stringify({ mode, ...row, generation: undefined });
}

function reconcileOriginalCopies(origin: Origin) {
  if (origin.conflict || origin.copies.length < 2) return;
  const { row } = origin;
  if (!row || 'pointAt' in row) return;
  const readings = completeReadings(row);
  if (!readings.length) return;
  // 同じ署名なら、完全な計数はイベント1点か連続区間の両端で揃う。
  const copies = origin.copies.map(({ copy }) => completeReadings(copy.row));
  const completed = readings.map((_, i) =>
    reconcileSnapshot(copies.map(values => ({ values: values[i] }))));
  if (completed.some(reading => reading.conflict)) {
    origin.conflict = true;
    return;
  }
  origin.completed = 'counts' in row ? { ...row, counts: completed[0].values }
    : { ...row, before: completed[0].values, after: completed[1].values };
}

function add(target: Totals, c: Counts) {
  for (const field of fields) {
    const current = target[field], increment = c[field];
    if (current === null || increment === null) target[field] = null;
    else {
      const sum = current + increment;
      if (!Number.isSafeInteger(sum)) return false;
      target[field] = sum;
    }
  }
  target.total = target.input === null || target.output === null ? null : target.input + target.output;
  return target.total === null || Number.isSafeInteger(target.total);
}

// A partial reading whose reported value already occurs in a complete pair
// adds no alternative. Keep the extrema of the remaining partial candidates.
type Candidate = { values?: Counts };
type Bounds = { low: number; high: number };
function unmatchedReadings(entries: Iterable<Candidate>, total: Field, inner: Field) {
  const totals = new Set<number>(), inners = new Set<number>();
  for (const { values } of entries) {
    if (!values) continue;
    const whole = values[total], part = values[inner];
    if (whole === null || part === null || !validCounterPair(whole, part)) continue;
    totals.add(whole);
    inners.add(part);
  }
  const unmatched: Partial<Record<Field, Bounds>> = {};
  for (const { values } of entries) {
    if (!values || (values[total] === null) === (values[inner] === null)) continue;
    const field = values[total] === null ? inner : total;
    const value = values[field];
    if (value === null || (field === total ? totals : inners).has(value)) continue;
    const seen = unmatched[field] ??= { low: value, high: value };
    seen.low = Math.min(value, seen.low);
    seen.high = Math.max(value, seen.high);
  }
  return unmatched;
}

function reconcileSnapshot(entries: Iterable<Candidate>, qualifiedPairsOnly = false) {
  const values = blank(), minimum = blank(), maximum = blank();
  const remainders: Partial<Record<Field, Bounds>> = {};
  let conflict = false;
  for (const [total, inner] of counterPairs) {
    let low = Infinity, high = -Infinity, partial = false;
    for (const { values: reading } of entries) {
      if (!reading || (qualifiedPairsOnly && !validCounterPair(reading[total], reading[inner]))) continue;
      for (const field of [total, inner]) {
        const value = reading[field];
        if (value === null) continue;
        minimum[field] = Math.min(minimum[field] ?? Infinity, value);
        maximum[field] = Math.max(maximum[field] ?? -Infinity, value);
      }
      const whole = reading[total], part = reading[inner];
      if (whole === null || part === null) partial = true;
      else {
        const remainder = whole - part;
        low = Math.min(low, remainder);
        high = Math.max(high, remainder);
      }
    }
    for (const field of [total, inner]) {
      const agreed = minimum[field] === maximum[field];
      values[field] = agreed ? minimum[field] : null;
      if (!agreed) conflict = true;
    }
    if (!validCounterPair(values[total], values[inner])) {
      values[total] = values[inner] = null;
      conflict = true;
    }
    if (low !== Infinity) remainders[total] = { low, high };
    const paired = remainders[total];
    if (qualifiedPairsOnly && partial && paired) {
      const unmatched = unmatchedReadings(entries, total, inner);
      const largest = unmatched[total]?.high, smallest = unmatched[inner]?.low;
      // An unresolved total may be entirely cached; an unresolved subcount
      // may accompany any representable total at least as large as itself.
      if (largest !== undefined) {
        minimum[inner] = 0;
        maximum[inner] = Math.max(registered(maximum[inner]), largest);
        paired.low = 0;
        paired.high = Math.max(paired.high, largest);
      }
      if (smallest !== undefined) {
        minimum[total] = Math.min(registered(minimum[total]), smallest);
        maximum[total] = Number.MAX_SAFE_INTEGER;
        paired.low = 0;
        paired.high = Math.max(paired.high, Number.MAX_SAFE_INTEGER - smallest);
      }
    }
    if (!validCounterPair(maximum[total], minimum[inner])) {
      minimum[total] = maximum[total] = minimum[inner] = maximum[inner] = null;
    }
  }
  return { conflict, values, minimum, maximum, remainders };
}

function visitOverlappingIntervals<T extends Period>(intervals: T[], visit: (group: T[], end: number) => void) {
  intervals.sort((a, b) => a.start - b.start || a.end - b.end);
  let group: T[] = [], groupEnd = -Infinity;
  for (const interval of intervals) {
    if (interval.start >= groupEnd) {
      if (group.length) visit(group, groupEnd);
      group = []; groupEnd = -Infinity;
    }
    group.push(interval);
    groupEnd = Math.max(groupEnd, interval.end);
  }
  if (group.length) visit(group, groupEnd);
}

function overlappingIntervalIds(intervals: Span[]) {
  const overlap = new Set<string | null>();
  visitOverlappingIntervals(intervals, group => {
    if (group.length > 1) for (const item of group) overlap.add(item.id);
  });
  return overlap;
}

function quarantine(owners: (Owner | null)[], id: string, code: Reason) {
  for (const owner of owners) {
    if (owner) {
      owner.badIds.add(id);
      reason(owner, code);
    }
  }
}

function recordReading<T>(index: Map<number, Set<T>>, at: number, reading: T) {
  const entries = index.get(at) ?? new Set<T>();
  entries.add(reading);
  index.set(at, entries);
}

function markIntervalsAt(source: Span[], times: Set<number>, bad: Set<string>) {
  const ordered = [...times].sort((a, b) => a - b);
  const intervals = source.slice().sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const { id, start, end } of intervals) {
    while (cursor < ordered.length && ordered[cursor] < start) cursor++;
    if (id !== null && cursor < ordered.length && ordered[cursor] <= end) bad.add(id);
  }
}

function conflictsWithKnownCounts(bounds: { total: number; inner: number; other: number },
  totalMin: Count, totalMax: Count, innerMin: Count, innerMax: Count, otherMin: Count, otherMax: Count) {
  // A conflict is certain only if even the most permissive current candidate
  // breaks an earlier bound. Carry forward only what every candidate proves.
  const previousInner = Math.max(bounds.inner, innerMin ?? -Infinity);
  const inconsistent = (innerMax !== null && innerMax < bounds.inner) ||
    (otherMax !== null && otherMax < bounds.other) ||
    (totalMax !== null && (totalMax < bounds.total || totalMax - previousInner < bounds.other));
  bounds.inner = previousInner;
  if (totalMin !== null) bounds.total = Math.max(bounds.total, totalMin);
  if (innerMax !== null) bounds.other = Math.max(bounds.other, bounds.total - innerMax);
  if (otherMin !== null) bounds.other = Math.max(bounds.other, otherMin);
  return inconsistent;
}

type TimedSnapshot = [number, ReturnType<typeof reconcileSnapshot>];
function collectGenerationConflicts(points: TimedSnapshot[], atTimes: Set<number>, reverse: boolean) {
  const lowest = reverse ? -Infinity : 0;
  const bounds = counterPairs.map(() => ({ total: lowest, inner: lowest, other: lowest }));
  const oriented = (n: Count) => n === null ? null : reverse ? -n : n;
  for (const [at, snapshot] of points) {
    const lower = reverse ? snapshot.maximum : snapshot.minimum;
    const upper = reverse ? snapshot.minimum : snapshot.maximum;
    for (const [index, [total, inner]] of counterPairs.entries()) {
      const pairs = snapshot.remainders[total];
      const otherMin = pairs ? oriented(reverse ? pairs.high : pairs.low) : null;
      const otherMax = pairs ? oriented(reverse ? pairs.low : pairs.high) : null;
      if (conflictsWithKnownCounts(bounds[index], oriented(lower[total]), oriented(upper[total]),
        oriented(lower[inner]), oriented(upper[inner]), otherMin, otherMax)) atTimes.add(at);
    }
  }
}

function snapshotsWithin(rows: [number, LocalReadings][], start: number, end: number) {
  let left = 0, right = rows.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (rows[middle][0] < start) left = middle + 1;
    else right = middle;
  }
  const selected = [];
  while (left < rows.length && rows[left][0] <= end) selected.push(rows[left++]);
  return selected;
}

function keepFurthest<T extends Span>(interval: T, pair: T[]) {
  const first = pair[0];
  // Keep the furthest ends with distinct IDs (generation or observation).
  if (!first || interval.end > first.end) {
    if (first?.id !== interval.id) pair[1] = first;
    pair[0] = interval;
  } else if (first.id !== interval.id && (!pair[1] || interval.end > pair[1].end)) {
    pair[1] = interval;
  }
}

function compareExclusiveOverlaps(groups: Group[], reportWindows: Map<Owner, ReportWindow>) {
  const viewFor = (owner: Owner) => registered(reportWindows.get(owner));
  for (const { possible, claims } of groups) {
    const windows = claims.map(claim => ({ ...claim,
      start: Math.max(claim.start, viewFor(claim.owner).start), end: Math.min(claim.end, viewFor(claim.owner).end),
    })).filter(window => viewFor(window.owner).active && window.start < window.end).sort((a, b) => a.end - b.end);
    // Compare the actual intervals even if another owner's own period clips its observation.
    const all: Claim[] = [], untagged: Claim[] = [];
    let cursor = 0;
    for (const window of windows) {
      while (cursor < claims.length && claims[cursor].start < window.end) {
        const claim = claims[cursor++];
        keepFurthest(claim, all);
        if (!claim.tagged) keepFurthest(claim, untagged);
      }
      const [first, second] = possible && window.tagged ? untagged : all;
      const other = first?.id === window.id ? second : first;
      if (other && other.end > window.start) {
        const view = viewFor(window.owner);
        view.badIds.add(window.id);
        reason(view.r, 'overlap');
      }
    }
  }
}

function reportWindow(owner: Owner | null, r: Measurement, period: Period | null, cutoff?: Count) {
  if (!owner) {
    r.observed = null;
    reason(r, 'invalid_run');
    return null;
  }
  const { run } = owner;
  cutoff ??= Infinity;
  const start = period === null ? run.started : Math.max(run.started, period.start);
  const end = Math.min(run.ended === null ? Infinity : run.ended, period === null ? Infinity : period.end, cutoff);
  const instant = run.ended === run.started;
  const active = instant ? (period === null || (period.start <= run.started && run.started < period.end)) && run.started < cutoff : start < end;
  const { usage } = owner;
  const state = { r, start, end, active, instant, badIds: new Set(owner.badIds) };
  if (!active) { r.total = zero(); return state; }
  if (!owner.validMetadata) {
    r.observed = null; reason(r, 'invalid_usage');
  } else {
    if (usage.scope !== 'exclusive') { r.observed = null; reason(r, 'non_exclusive'); }
    if (!usage.complete) reason(r, 'incomplete');
    if (end === Infinity) reason(r, 'open_run');
    if (instant && usage.mode === 'cumulative') reason(r, 'zero_duration');
    if (usage.mode === 'events') {
      if (usage.completeThrough === undefined) {
        if (run.ended === null) reason(r, 'missing_coverage');
      } else if (!owner.valid || usage.completeThrough === null) {
        r.observed = null; reason(r, 'invalid_coverage');
      } else if (end > usage.completeThrough || (instant && end === usage.completeThrough)) {
        reason(r, 'incomplete_coverage');
      }
    }
  }
  for (const code of owner.reasons) reason(r, code);
  return state;
}

function observationOwner(run: UsageRun | null): Owner | null {
  if (!run || !time(run.started) || (run.ended !== null && (!time(run.ended) || run.ended < run.started))) return null;
  const input = run.usage;
  const { mode, scope, source, complete, completeThrough } = input ?? {};
  const usage: Owner['usage'] = {
    mode: mode === 'events' || mode === 'cumulative' ? mode : null,
    scope: scope === 'exclusive' || scope === 'inclusive' || scope === 'unknown' ? scope : null,
    complete, completeThrough,
  };
  const hasRows = Array.isArray(input?.rows);
  const validMetadata = hasRows && typeof source === 'string' && sources.has(source) &&
    usage.scope !== null && usage.mode !== null && typeof complete === 'boolean';
  // 取得上限の形式と開始時刻は準備時に確定し、各集計窓の終端とは別に照合する。
  const valid = validMetadata && (usage.mode !== 'events' || usage.completeThrough === undefined ||
    (time(usage.completeThrough) && usage.completeThrough >= run.started));
  return { run: { started: run.started, ended: run.ended }, usage, validMetadata, valid, hasRows,
    copies: [], canonical: new Set(), variants: [], badIds: new Set(), reasons: [],
    local: new Map(), breaks: new Set(), intervals: [], resets: [], rowValidity: new Map() };
}

// 空のイベント列には帰属や加算の対象がない。全試行窓の被覆だけを通常の計測と同じ条件で確認する。
export function confirmedEmptyEvents(run: UsageRun) {
  if (run.usage?.mode !== 'events' || run.usage.rows?.length !== 0) return false;
  const row = result();
  reportWindow(observationOwner(run), row, null);
  return row.reasons.length === 0;
}

// This is the sole calculation of an increment and its admissibility. Missing
// fields are retained so complementary readings can still validate a shared ID.
function assessRow(owner: Owner, row: Row): Assessment {
  const { run, usage } = owner;
  const event = 'at' in row, instant = run.started === run.ended;
  const from = event ? row.at : row.from, to = event ? row.at : row.to;
  const outsideRun = from < run.started || (run.ended !== null && (event && !instant ? to >= run.ended : to > run.ended));
  const outsideCoverage = event && time(usage.completeThrough) && row.at >= usage.completeThrough;
  const counts = event ? row.counts : blank();
  let issue: Issue | null = null;
  if (!event) {
    for (const field of fields) {
      const before = row.before[field], after = row.after[field];
      counts[field] = before === null || after === null ? null : after - before;
    }
    if (!row.sameGeneration || fields.some(field => {
      const value = counts[field];
      return value !== null && value < 0;
    })) issue = 'reset';
    else if (!validCounterPair(counts.input, counts.cachedInput) || !validCounterPair(counts.output, counts.reasoning)) {
      issue = 'invalid_delta';
    }
  }
  return { counts, issue, outsideRun, outsideCoverage };
}

// Prepare allocation only after every supplying owner and its original row
// qualify. The shared readings do not certify additional endpoints in a stream.
function resolveOwnership(states: (Owner | null)[], origins: Map<string, Origin>) {
  for (const [id, origin] of origins) {
    if (origin.conflict || (origin.indexes.size === 1 && !origin.completed)) continue;
    const owners = [...origin.indexes].map(index => states[index]);
    if (!owners.every(owner => owner?.valid && owner.rowValidity.get(id) &&
        (owner.usage.scope === 'exclusive' || owner.usage.scope === 'inclusive')) ||
        owners.filter(owner => owner?.usage.scope === 'exclusive').length !== 1) continue;
    origin.assignable = true;
    if (!origin.completed) continue;
    for (const { owner, copy } of origin.copies) {
      if (!owner || !copy.row || !owner.canonical.has(copy.row)) continue;
      const assessment = assessRow(owner, origin.completed);
      copy.row.assessment = assessment;
      if (assessment.issue) {
        owner.rowValidity.set(id, false);
        origin.assignable = false;
      }
    }
  }
}

// Register IDs before qualification. Copies may complete optional subcounts
// only when both primary counters, timestamps and interval semantics agree.
function readOrigins(runs: readonly (UsageRun | null)[], states: (Owner | null)[]) {
  const origins = new Map<string, Origin>();
  runs.forEach((run, index) => {
    const owner = states[index], usage = run?.usage;
    if (!Array.isArray(usage?.rows)) return;
    const seen = new Set<string>();
    const rows: readonly unknown[] = usage.rows;
    for (const value of rows) {
      const raw: RawRow | null = value && (typeof value === 'object' || typeof value === 'function') ? value : null;
      const copy = readCopy(raw, usage.mode, owner);
      const { id, row, evidence } = copy;
      const cumulative = 'endpoints' in copy;
      if (owner) {
        owner.copies.push(copy);
        if (!evidence || (cumulative && copy.point && !copy.endpoints.length)) reason(owner, 'invalid_row');
        if (row) {
          owner.variants.push(row);
          if (!seen.has(row.id)) owner.canonical.add(row);
        }
      }
      if (!id) continue;
      const signature = originSignature(usage.mode, evidence) ?? (cumulative && copy.coverageEligible
        ? JSON.stringify(['partial', copy.from, copy.to, copy.sameGeneration, copy.endpoints.map(e => e.values)]) : null);
      const origin: Origin = origins.get(id) ?? { row: evidence, signature, copies: [], indexes: new Set(),
        keys: new Set(), readings: new Set(), conflict: false };
      if (origin.copies.length && (!signature || signature !== origin.signature)) origin.conflict = true;
      // A declared interval has a position even if its counters are
      // missing. A stand-alone point still requires a measured value.
      if (cumulative && copy.generation && owner?.valid && (copy.inRun || copy.endpoints.length ||
          (copy.sameGeneration === true && copy.positioned))) origin.keys.add(copy.generation);
      if (origin.keys.size > 1) origin.conflict = true;
      // Compare the declared position without the measured amounts.
      const position = cumulative && copy.point ? JSON.stringify(['point', copy.from ?? copy.to]) :
        JSON.stringify([copy.from, copy.to, copy.sameGeneration]);
      origin.position ??= position;
      if (position !== origin.position) origin.misplaced = true;
      copy.origin = origin;
      if (cumulative && copy.endpoints.length && owner?.valid) {
        origin.readings.add(signature);
      }
      origin.copies.push({ owner, copy });
      origin.indexes.add(index);
      origins.set(id, origin);
      seen.add(id);
    }
  });
  for (const origin of origins.values()) reconcileOriginalCopies(origin);
  return origins;
}

// A trial declares one interval per original, position and continuity.
// Reading variants remain separate for the later numeric checks.
function trialClaims(owner: Owner, witnesses: Span[]) {
  const claims = new Map<string, Coverage>();
  for (const copy of owner.copies) {
    if (!('endpoints' in copy)) continue;
    const { id, from, to, generation, sameGeneration, origin, coverageEligible, endpoints } = copy;
    if (coverageEligible) {
      const position = JSON.stringify([id, from, to, sameGeneration]);
      const claim: Coverage = claims.get(position) ?? { id, from, to, sameGeneration, origin, keys: new Set() };
      if (generation) claim.keys.add(generation);
      claims.set(position, claim);
    }
    if (!id || (!copy.point && sameGeneration !== undefined)) continue;
    const key = generation ?? (origin && !origin.misplaced && origin.keys.size === 1 ? origin.keys.values().next().value : null);
    if (key) for (const entry of endpoints) if (entry.valid) witnesses.push({ id: key, start: entry.at, end: entry.at });
  }
  return [...claims.values()];
}

// A missing clock leaves the rest of this trial in doubt. An uncertain
// generation is never proof that two claims refer to distinct counters.
// No numeric validation or successful allocation can withdraw a claim.
function prepareClaims(owners: Owner[]) {
  const all: Claim[] = [], byKey = new Map<string, Claim[]>(), disputed = new Set<string>();
  for (const owner of owners) {
    if (owner.usage?.mode !== 'cumulative') continue;
    const witnesses: Span[] = [], ranges: (Interval & { key: string })[] = [];
    owner.coverage = trialClaims(owner, witnesses);
    if (!owner.valid) continue;
    for (const { id, from, to, sameGeneration, origin, keys } of owner.coverage) {
      if (!id || !origin) continue;
      const start = Math.max(owner.run.started, from ?? -Infinity);
      const end = Math.min(owner.run.ended ?? Infinity, to ?? Infinity);
      if (start >= end) continue;
      const consistent = !origin.misplaced && origin.keys.size <= 1;
      const dated = from !== null || to !== null;
      if (sameGeneration === true && dated) {
        // A matching copy elsewhere can expose a contradiction, but
        // independence requires an explicit key in this trial.
        const candidateKeys = keys.size || !consistent ? keys : origin.keys;
        for (const key of candidateKeys) {
          ranges.push({ id, key, start, end });
          witnesses.push({ id: key, start, end });
        }
      } else if (sameGeneration === false && dated) {
        // Even a partially dated reset can cast doubt on a claim. Only
        // a verified reset can establish a break in numeric continuity.
        witnesses.push({ id: null, start, end });
      }
      if (owner.usage.scope === 'exclusive') {
        const generation = keys.size === 1 ? registered(keys.values().next().value) : null;
        const tagged = Boolean(dated && sameGeneration === true && generation && consistent &&
          (!origin.keys.size || origin.keys.has(generation)));
        all.push({ id, owner, start, end, generation, tagged });
      }
    }
    // A point counts only strictly inside the interval. A touching range
    // can legitimately belong to a different generation at a reset.
    witnesses.sort((a, b) => a.start - b.start);
    const furthest: Span[] = [];
    let cursor = 0;
    for (const range of ranges.sort((a, b) => a.end - b.end)) {
      while (cursor < witnesses.length && witnesses[cursor].start < range.end) {
        keepFurthest(witnesses[cursor++], furthest);
      }
      const other = furthest[0]?.id === range.key ? furthest[1] : furthest[0];
      if (other && other.end > range.start) disputed.add(range.id);
    }
  }
  for (const claim of all) {
    if (disputed.has(claim.id)) claim.tagged = false;
    if (!claim.tagged || !claim.generation) continue;
    const grouped = byKey.get(claim.generation) ?? [];
    grouped.push(claim);
    byKey.set(claim.generation, grouped);
  }
  // Across all claims we need at least one unknown key. Within each
  // verified generation any overlap is a possible duplicate.
  const counters = [all, ...byKey.values()].map(claims => ({
    possible: claims === all, claims: claims.sort((a, b) => a.start - b.start),
  }));
  return { counters, disputed };
}

function stream(): Stream {
  return { intervals: [], points: new Map() };
}

function compareStream({ intervals, points }: Stream, bad: Set<string>) {
  if (!intervals.length) return;
  const conflicts = new Set<number>();
  const ordered = [...points].sort(([a], [b]) => a - b).map<TimedSnapshot>(([at, entries]) => {
    const snapshot = reconcileSnapshot(entries, true);
    if (snapshot.conflict || [...entries].some(entry => !entry.valid)) conflicts.add(at);
    return [at, snapshot];
  });
  collectGenerationConflicts(ordered, conflicts, false);
  collectGenerationConflicts(ordered.reverse(), conflicts, true);
  markIntervalsAt(intervals, conflicts, bad);
}

function streamFor(index: Map<string, Stream>, key: string) {
  const group = index.get(key) ?? stream();
  index.set(key, group);
  return group;
}

// Resolve only evidence recorded at this very coordinate. A missing side,
// invalid reading or later local match cannot attest a different value.
function indexReadings(owners: Owner[]) {
  const anchors = new Map<string, Anchor>();
  for (const owner of owners) {
    for (const copy of owner.copies) {
      if (!('endpoints' in copy) || !copy.id || !copy.origin) continue;
      const { id, row, generation, sameGeneration, origin, inRun, endpoints, point } = copy;
      const reset = sameGeneration === false && inRun;
      if (reset && row && !origin.conflict) {
        owner.breaks.add(row.from);
        owner.breaks.add(row.to);
        owner.resets.push({ start: row.from, end: row.to });
      }
      const key = !origin.conflict && origin.keys.size === 1 ? origin.keys.values().next().value : generation;
      if (row?.sameGeneration && inRun && owner.canonical.has(row) && !origin.conflict && !registered(row.assessment).issue) {
        owner.intervals.push({ id, start: row.from, end: row.to, key });
      }
      for (const endpoint of endpoints) {
        if (reset && !endpoint.valid) continue;
        const entry = { ...endpoint, key: reset ? null : key, point, reset };
        recordReading<LocalReading>(owner.local, entry.at, entry);
        if (!entry.valid) continue;
        const single = endpoints.filter(e => e.valid).length === 1;
        if (!(point || sameGeneration === true || reset || (sameGeneration === undefined && single))) continue;
        const position = id + '/' + (point ? 'point' : entry.side) + '/' + entry.at;
        const anchor: Anchor = anchors.get(position) ?? { entries: [], keys: new Set() };
        if (entry.key) anchor.keys.add(entry.key);
        anchor.entries.push(Object.assign(entry, {
          owner, whole: Boolean(row && inRun), conflict: origin.conflict,
          disputed: origin.conflict && origin.readings.size > 1, partial: !row && !point,
        }));
        anchors.set(position, anchor);
      }
    }
  }
  return anchors;
}

// Share a single consistency check at a directly repeated observation.
// Its bounds never supply a missing amount or a generation to another trial.
function checkAnchors(anchors: Map<string, Anchor>) {
  const additions: [Owner, LocalReading][] = [];
  for (const { entries, keys } of anchors.values()) {
    if (entries.length < 2 || keys.size > 1) continue;
    const { at, reset, side, point, owner } = entries[0];
    if (entries.every(entry => entry.owner === owner)) continue;
    if (entries.some(e => e.reset !== reset)) continue;
    const witnesses = new Set<Reading>(entries);
    for (const entry of entries) {
      if (!entry.whole && !entry.point) continue;
      const readings = registered(entry.owner.local.get(at));
      if (!readings.summary) {
        const complete = [...readings].filter(e => e.valid && (e.whole || e.point) && !e.reset);
        const keys = new Set(complete.map(e => e.key).filter(Boolean));
        readings.summary = new Map();
        if (keys.size <= 1) {
          for (const type of ['start', 'end', 'interval', 'all']) {
            const selected = complete.filter(e => type === 'all' || (!e.point && (type === 'interval' || type === e.side)));
            if (!selected.length) continue;
            const { conflict, values } = reconcileSnapshot(selected);
            readings.summary.set(type, { values, valid: !conflict, key: keys.values().next().value });
          }
        }
      }
      const mode = reset ? (side === 'start' ? 'end' : 'start') : entry.point ? 'interval' : 'all';
      const match = readings.summary.get(mode);
      if (match) witnesses.add(match);
    }
    const labels = new Set([...witnesses].map(e => e.key).filter(Boolean));
    if (labels.size > 1) continue;
    const { conflict, values } = reconcileSnapshot(witnesses);
    const reading = { at, values, valid: !conflict && [...witnesses].every(e => e.valid),
      reset, side, point, key: labels.values().next().value };
    for (const entry of entries) additions.push([entry.owner, reading]);
  }
  for (const [owner, reading] of additions) recordReading(owner.local, reading.at, reading);
}

// Visit overlapping intervals once as a group. Only non-overlapping rows
// can form local chains. Each observation occurs in at most two groups.
function checkLocal(owner: Owner, originals: Map<string, Stream>, disputed: Set<string>, bad: Set<string>) {
  const localConflicts = new Set<string>();
  const ordered = [...owner.local].sort(([a], [b]) => a - b);
  const resets = owner.resets.sort((a, b) => a.start - b.start);
  let cursor = 0, resetEnd = -Infinity;
  for (const range of owner.intervals.sort((a, b) => a.end - b.end)) {
    while (cursor < resets.length && resets[cursor].start < range.end) resetEnd = Math.max(resetEnd, resets[cursor++].end);
    if (resetEnd > range.start) localConflicts.add(range.id);
  }
  let chain = stream(), last: Count = null, key: string | null | undefined;
  visitOverlappingIntervals(owner.intervals, (ranges, end) => {
    const start = ranges[0].start;
    const rows = snapshotsWithin(ordered, start, end);
    const keys = new Set(ranges.map(range => range.key).filter(Boolean));
    for (const [at, entries] of rows) {
      if (at === start || at === end) continue;
      for (const entry of entries) if (entry.point && entry.valid && entry.key && entry.id) keys.add(entry.key);
    }
    if (keys.size > 1) {
      for (const range of ranges) bad.add(range.id);
      last = null;
      return;
    }
    const generation = keys.values().next().value;
    const local: Stream = { intervals: ranges, points: new Map() };
    const original = ranges.length === 1 ? streamFor(originals, ranges[0].id) : null;
    if (original) original.intervals.push(ranges[0]);
    for (const [at, entries] of rows) {
      const atBreak = owner.breaks.has(at);
      const labels = new Set([...entries].map(entry => entry.key).filter(Boolean));
      for (const entry of entries) {
        if (entry.key && generation && entry.key !== generation) continue;
        if (entry.point && !entry.key && (labels.size > 1 || atBreak)) continue;
        if (entry.reset) {
          if (entry.side === 'start' ? at !== end : at !== start) continue;
        } else if (atBreak && !entry.point &&
            ((at === end && entry.side === 'start') || (at === start && entry.side === 'end'))) continue;
        recordReading(local.points, at, entry);
        if (original) recordReading(original.points, at, entry);
      }
    }
    // A missing field does not break continuity. Check the known fields
    // first so that a directly refuted interval cannot link two neighbors.
    compareStream(local, localConflicts);
    const link = ranges.length === 1 && !localConflicts.has(ranges[0].id) && !disputed.has(ranges[0].id);
    if (start !== last || owner.breaks.has(start) || !link || (key && generation && key !== generation)) {
      if (chain.intervals.length > 1) compareStream(chain, bad);
      chain = stream();
      key = null;
    }
    last = link ? end : null;
    if (!link) return;
    key ??= generation;
    chain.intervals.push(ranges[0]);
    for (const [at, entries] of local.points) {
      for (const entry of entries) recordReading(chain.points, at, entry);
    }
  });
  if (chain.intervals.length > 1) compareStream(chain, bad);
  for (const id of localConflicts) bad.add(id);
}

// Only a direct key authenticates a reading across trials. A refuted
// interval cannot lend either of its values to a remote generation.
function checkCounters(owners: Owner[], disputed: Set<string>) {
  const bad = new Set(disputed);
  const counters = owners.filter(owner => owner.valid && owner.usage.mode === 'cumulative');
  const generations = new Map<string, Stream>(), originals = new Map<string, Stream>();
  const anchors = indexReadings(counters);
  checkAnchors(anchors);
  for (const owner of counters) checkLocal(owner, originals, disputed, bad);
  for (const group of originals.values()) if (group.intervals.length > 1) compareStream(group, bad);
  for (const { entries, keys } of anchors.values()) {
    if (keys.size !== 1) continue;
    const group = streamFor(generations, registered(keys.values().next().value));
    if (entries.some(e => e.disputed) && (entries.some(e => e.partial) || reconcileSnapshot(entries).conflict)) {
      recordReading(group.points, entries[0].at, { valid: false });
    }
    for (const entry of entries) {
      if (!bad.has(entry.id) && entry.key && !entry.conflict) recordReading(group.points, entry.at, entry);
    }
  }
  for (const owner of counters) for (const range of owner.intervals) {
    if (range.key) streamFor(generations, range.key).intervals.push(range);
  }
  for (const group of generations.values()) compareStream(group, bad);
  return bad;
}

function prepareOwners(runs: readonly (UsageRun | null)[]) {
  const states = runs.map(observationOwner);
  const owners = states.filter(owner => owner !== null);
  const origins = readOrigins(runs, states);
  const { counters, disputed } = prepareClaims(owners);
  for (const owner of owners) {
    for (const row of owner.variants) {
      row.assessment = assessRow(owner, row);
      if (owner.canonical.has(row)) {
        const { outsideRun, outsideCoverage, issue } = row.assessment;
        owner.rowValidity.set(row.id, owner.valid && !outsideRun && !outsideCoverage && !issue);
      }
    }
  }
  resolveOwnership(states, origins);
  const mismatchIds = checkCounters(owners, disputed);
  for (const [id, origin] of origins) {
    if (origin.conflict || (origin.indexes.size > 1 && !(origin.row && 'pointAt' in origin.row) &&
        (!origin.assignable || mismatchIds.has(id)))) {
      quarantine([...origin.indexes].map(i => states[i]), id, 'conflicting_id');
    }
  }
  return { states, mismatchIds, counters };
}

function validateWindow(count: number, period: Period | null, cutoffs: unknown): asserts cutoffs is Cutoffs | undefined {
  if ((period !== null && (!period || !time(period.start) || !time(period.end) || period.start >= period.end)) ||
      (cutoffs !== undefined && (!Array.isArray(cutoffs) || cutoffs.length !== count ||
      Array.from(cutoffs).some(value => value !== null && !time(value))))) throw new TypeError('invalid_measurement_input');
}

function measurePrepared({ states, mismatchIds, counters }: ReturnType<typeof prepareOwners>,
  period: Period | null, cutoffs?: Cutoffs) {
  const results = states.map(() => result());
  const windows = new Map<Owner, ReportWindow>();
  states.forEach((owner, i) => {
    const window = reportWindow(owner, results[i], period, cutoffs?.[i]);
    if (owner && window) windows.set(owner, window);
  });
  compareExclusiveOverlaps(counters, windows);
  const positiveRunIndices = new Set<number>();
  for (const [index, s] of states.entries()) {
    if (!s) continue;
    const window = windows.get(s);
    if (!window?.active || !s.hasRows || s.usage.mode === null) continue;
    const { run, usage } = s;
    const { r, start, end, instant } = window;
    const intervals: Span[] = [];
    for (const { from, to, id } of s.coverage ?? []) {
      const hasFrom = from !== null, hasTo = to !== null;
      if ((hasTo && to <= start && (!hasFrom || from <= start)) ||
          (hasFrom && from >= end && (!hasTo || to >= end))) continue;
      if (hasFrom !== hasTo) {
        intervals.push({ id: null, start: hasFrom ? Math.max(start, from) : start,
          end: hasTo ? Math.min(end, to) : end });
      } else if (!hasFrom || !hasTo) r.observed = null;
      // Invalid clock pairs bound only a local uncertainty. A zero-width
      // pair can intersect an interval's interior but provides no coverage.
      else intervals.push({ id, start: Math.max(start, Math.min(from, to)), end: Math.min(end, Math.max(from, to)) });
    }
    // Coverage and ownership determine whether a row is attributable. Overflow
    // of the combined subtotal cannot revoke an individually measured value.
    const attributable = r.observed !== null;
    const overlapIds = overlappingIntervalIds(intervals);
    if (overlapIds.size) reason(r, 'overlap');
    // All variants contribute diagnostics; only a valid canonical row contributes usage.
    for (const row of s.variants) {
      const event = 'at' in row;
      const { counts: counters, issue, outsideRun, outsideCoverage } = registered(row.assessment);
      if (outsideRun) { reason(r, 'outside_run'); continue; }
      if (outsideCoverage) { reason(r, 'outside_coverage'); continue; }
      let usable = usage.scope === 'exclusive' && s.valid && s.canonical.has(row) && !window.badIds.has(row.id);
      if (event) {
        if (instant ? row.at !== run.started : row.at < start || row.at >= end) continue;
      } else {
        if (row.to <= start || row.from >= end) continue;
        if (overlapIds.has(row.id)) usable = false;
        if (mismatchIds.has(row.id)) { reason(r, 'discontinuity'); usable = false; }
        if (row.from < start || row.to > end) { reason(r, 'boundary'); usable = false; }
        if (issue) { reason(r, issue); usable = false; }
      }
      const { input, output } = counters;
      const incomplete = input === null || output === null;
      const minimumTotal = (input ?? counters.cachedInput ?? 0) + (output ?? counters.reasoning ?? 0);
      if (attributable && usable && minimumTotal > 0 && Number.isSafeInteger(minimumTotal)) positiveRunIndices.add(index);
      if (incomplete) { reason(r, 'missing_counts'); usable = false; }
      if (!usable) continue;
      r.events++;
      r.originIds.push(row.id);
      if (r.observed && !add(r.observed, counters)) { r.observed = null; reason(r, 'overflow'); }
    }
    if (usage.mode === 'cumulative') {
      let cursor = start;
      for (const item of intervals) {
        if (item.start < cursor) reason(r, 'overlap');
        if (item.start > cursor && usage.complete) reason(r, 'gap');
        cursor = Math.max(cursor, item.end);
      }
      if (usage.complete && cursor < end) reason(r, 'gap');
    }
    if (r.events === 0 && r.reasons.length > 0) r.observed = null;
    if (r.observed === null) r.originIds = [];
    if (r.reasons.length === 0 && r.observed !== null) r.total = { ...r.observed };
  }
  return { rows: results, positiveRunIndices, windows };
}

// 全試行の帰属を照合してから、同じ準備順で両窓を対応付ける。
// 窓外の試行だけを null とし、窓内の実測ゼロや欠測は行のまま残す。
export function measureTeamUsage(runs: readonly UsageRun[], period: Period, cutoffs: Cutoffs) {
  validateWindow(runs.length, period, cutoffs);
  const evidence = prepareOwners(runs);
  const lifetime = measurePrepared(evidence, null, cutoffs);
  const current = measurePrepared(evidence, period);
  return evidence.states.map((owner, i) => ({
    current: owner && current.windows.get(owner)?.active ? current.rows[i] : null,
    lifetime: owner && lifetime.windows.get(owner)?.active ? lifetime.rows[i] : null,
    positive: lifetime.positiveRunIndices.has(i),
  }));
}

/** Prepare the original observations once for independent period and acceptance reports. */
export function prepareUsage(runs: readonly (UsageRun | null)[]) {
  if (!Array.isArray(runs)) throw new TypeError('invalid_measurement_input');
  const evidence = prepareOwners(runs);
  const measureWithEvidence = (period: Period | null, cutoffs?: Cutoffs) => {
    validateWindow(evidence.states.length, period, cutoffs);
    const { rows, positiveRunIndices } = measurePrepared(evidence, period, cutoffs);
    return { rows, positiveRunIndices };
  };
  return { measureWithEvidence, measure: (period: Period | null, cutoffs?: Cutoffs) => measureWithEvidence(period, cutoffs).rows };
}

export function measureUsage(runs: readonly (UsageRun | null)[], period: Period | null, cutoffs?: Cutoffs) {
  if (!Array.isArray(runs)) throw new TypeError('invalid_measurement_input');
  validateWindow(runs.length, period, cutoffs);
  return measurePrepared(prepareOwners(runs), period, cutoffs).rows;
}
