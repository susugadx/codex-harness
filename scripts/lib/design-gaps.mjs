// 構造確認で選んだ観点ごとに、期待と利用入口の実測を照合する。
const cases = new Map([
  ['target', ['match', 'missing', 'stale']],
  ['list', ['populated', 'empty', 'unavailable']],
  ['command', ['single', 'multiple', 'absent']],
]);

const hasResult = (source, key) =>
  source != null && Object.hasOwn(source, key) &&
  typeof source[key] === 'string' && source[key].trim() !== '';

export function designGaps(kind, expected, observed) {
  const keys = cases.get(kind);
  if (!keys) throw new TypeError('unknown design case');
  return keys.filter(key => !hasResult(expected, key) || !hasResult(observed, key) ||
    expected[key] !== observed[key]);
}
