// 構造確認で選んだ観点ごとに、期待と利用入口の実測を照合する。
const cases = [
  ['target', ['match', 'missing', 'stale']],
  ['list', ['populated', 'empty', 'unavailable']],
  ['command', ['single', 'multiple', 'absent']],
] as const;
type CaseKey = typeof cases[number][1][number];
type Results = Partial<Record<CaseKey, unknown>>;
const keysByKind = new Map<string, readonly CaseKey[]>(cases);

function hasResult(source: unknown, key: CaseKey): source is Results {
  if (source === null || (typeof source !== 'object' && typeof source !== 'function') ||
      !Object.hasOwn(source, key)) return false;
  const values: Results = source;
  return typeof values[key] === 'string' && values[key].trim() !== '';
}

export function designGaps(kind: unknown, expected: unknown, observed: unknown) {
  const keys = typeof kind === 'string' && keysByKind.get(kind);
  if (!keys) throw new TypeError('unknown design case');
  return keys.filter(key => !hasResult(expected, key) || !hasResult(observed, key) ||
    expected[key] !== observed[key]);
}
