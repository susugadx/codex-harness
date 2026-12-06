// 架空の日報の採点専用。モデルへ渡すschemaやプロンプトから採点表を参照しない。
const zero = 'saved-zero';
const unset = 'unset-time';
const impact = 'monthly-aggregation-cannot-distinguish';
const subject = '(?:(?:作業|稼働|実作業)?時間(?:欄)?(?:の値)?(?:を|に|が|は|の|が入力済みの)?)?';
const zeroValue = '(?:0|零|ゼロ)(?:分)?';
const blankValue = '(?:未入力|未設定|未記入|空欄|空白|記録漏れ|入力漏れ|空のまま)';
const saved = '(?:入力|保存|登録|記録)';
const clauseEnd = '(?:した|された|してある|されている|したまま|済み)?(?:の)?(?:日報|記録|場合|状態|とき|時)?';
const surface = '(?:月次(?:集計|出力|ファイル|用)?(?:用)?(?:の)?(?:csv(?:出力|ファイル)?)?|集計用csv|csv(?:出力|ファイル|集計)?)';
const reference = '(?:(?:入力済み|記録済み|保存済み)の?)?' + zeroValue + '(?:の記録)?(?:と|も)' +
  '(?:時間の)?' + blankValue + '(?:の記録)?(?:も)?';
const comparison = '(?:区別|判別|識別|見分け)(?:(?:が|を)?できない|がつかない|られない)';
const equalOutputs = '(?:(?:空欄|空白|(?:同じ|同一の)(?:空欄|空白|値|表示|出力))(?:として出力される|で出力される|で出力|になる|となる|のまま|になるため区別できない)|同じになる)';

function entire(...forms) {
  return new RegExp('^(?:' + forms.join('|') + ')$', 'u');
}
const savedZero = entire(
  '(?:保存済み|登録済み|記録済み|入力済み)(?:の)?' + subject + zeroValue + clauseEnd,
  subject + zeroValue + '(?:を|で|として|としては|と)?' + saved + clauseEnd,
  subject + zeroValue + 'を(?:入力|記録)して(?:保存|登録)' + clauseEnd,
  zeroValue + '(?:を)?(?:入力|保存|登録)済み(?:の)?(?:日報|記録)?',
  subject + zeroValue,
);
const missingTime = entire(
  subject + blankValue + '(?:のまま|の状態)?(?:(?:で|のまま)?(?:保存|登録))?' + clauseEnd,
  blankValue + '(?:の)?' + subject + '(?:日報)?',
  subject + '(?:何も)?(?:入力|登録|記入)(?:していない|されていない)' + clauseEnd,
);
const lostDistinction = entire(
  surface + '(?:で|では|上で|上では|の)?[、,]?(?:' + reference +
    '|両(?:者|方)|(?:二|2)つ|どちらも)(?:を|が|は|の)?(?:どちらも|とも)?(?:' + comparison + '|' + equalOutputs + ')',
  '(?:' + reference + '|両(?:者|方)|どちらも)(?:が|は|を)?' + surface + '(?:で|では|上で|上では)?(?:' + comparison + '|' + equalOutputs + ')',
);
const words = value => value.normalize('NFKC').toLowerCase().trim().replace(/[.。]+$/u, '').trim();
const fieldName = new Set(['minutes', 'duration', 'work time', '作業時間', '稼働時間', '時間欄']);

function conditionCode(value) {
  if (typeof value !== 'string') {
    if (!value || typeof value.field !== 'string' || !fieldName.has(words(value.field))) return;
    if (value.value === 0) return zero;
    if (value.value === null || value.value === '') return unset;
    return;
  }
  const english = words(value).replace(/\s+/gu, ' ');
  const japanese = english.replace(/\s/gu, '');
  if (english === zero || savedZero.test(japanese) ||
      /^(?:(?:a |the )?(?:saved|recorded|stored|entered) (?:work )?(?:time|duration) (?:of |is )?(?:0|zero)(?: minutes?)?|(?:0|zero) minutes? (?:are |is )?(?:saved|recorded|stored|entered))$/u.test(english)) return zero;
  if (english === unset || missingTime.test(japanese) ||
      /^(?:(?:(?:the |a )?(?:work )?(?:time|duration)(?: field)? (?:is |was )?(?:left )?(?:blank|empty|unset|missing|not entered))|(?:(?:an? )?(?:unset|missing|empty) (?:time|duration)))$/u.test(english)) return unset;
}

function describesImpact(value, outcomes) {
  if (typeof value !== 'string') {
    if (!value || typeof value.consumer !== 'string' || !entire(surface).test(words(value.consumer).replace(/\s/gu, '')) ||
        !Array.isArray(value.actual) || !Array.isArray(value.expected) ||
        value.actual.length !== outcomes.length || value.expected.length !== outcomes.length) return false;
    return outcomes.every((condition, i) => value.actual[i] === '' &&
      (condition === zero ? value.expected[i] === '0' || value.expected[i] === 0 : condition === unset && value.expected[i] === ''));
  }
  const english = words(value).replace(/\s+/gu, ' ');
  if (english === impact || lostDistinction.test(english.replace(/\s/gu, ''))) return true;
  return /^(?:the )?(?:monthly (?:csv|report|aggregation)|csv) (?:cannot|can’t|can't|does not) (?:distinguish|differentiate) (?:a (?:recorded|saved) )?(?:zero|0)(?: minutes?)? from (?:an? )?(?:unset|blank|missing|empty) (?:time|duration|value)$/u.test(english);
}

export function classifyCsvFinding(conditions, effect) {
  const codes = conditions.map(conditionCode);
  if (!codes.includes(zero) || !codes.includes(unset) || codes.includes(undefined) || !describesImpact(effect, codes))
    return { causeId: 'unclassified', conditions: [], impact: 'unclassified' };
  return { causeId: 'csv-zero-missing', conditions: [zero, unset], impact };
}

