const required = ['id', 'title', 'owner', 'stage', 'next', 'revision', 'source'] as const;
const optional = ['review', 'decision', 'usage', 'acceptance'] as const;
type OptionalField = typeof optional[number];
export type DashboardItem = Record<typeof required[number], string> & Partial<Record<OptionalField, string>>;

function fields(record: unknown, keys: readonly string[]): asserts record is Record<string, unknown> {
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      Object.keys(record).some(key => !keys.includes(key))) throw new Error();
}

// 値を入れるのは HTML のテキスト部分だけ。空欄と省略を同じ表示にする。
function text(value: unknown) {
  if (typeof value !== 'string' || !value.isWellFormed() ||
      /[\p{Bidi_Control}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(value)) throw new Error();
  return value.trim().replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') || '未確認';
}

function validate(data: unknown) {
  fields(data, ['title', 'updatedAt', 'items']);
  if (!Array.isArray(data.items)) throw new Error();
  const keys = [...required, ...optional];
  const items = data.items.map((item: unknown): Required<DashboardItem> => {
    fields(item, keys);
    const detail = (key: OptionalField) => text(Object.hasOwn(item, key) ? item[key] : '');
    return {
      id: text(item.id), title: text(item.title), owner: text(item.owner), stage: text(item.stage),
      next: text(item.next), revision: text(item.revision), source: text(item.source),
      review: detail('review'), decision: detail('decision'), usage: detail('usage'), acceptance: detail('acceptance'),
    };
  });
  return { title: text(data.title), updatedAt: text(data.updatedAt), items };
}

const style = `
* { box-sizing: border-box }
body {
  margin: 0; color: #162f40; background: #f3f6f7;
  font: 1rem/1.65 system-ui, "Yu Gothic UI", sans-serif;
  overflow-wrap: anywhere; line-break: strict;
}
main { max-width: 72rem; margin: auto; padding: clamp(1rem, 4vw, 3rem) }
header, .heading { display: flex; flex-wrap: wrap; gap: .6rem 1.2rem; align-items: baseline }
header { justify-content: space-between; align-items: end; border-bottom: 2px solid; padding-bottom: 1rem }
h1, h2, p, dl, dd { margin: 0 }
h1 { font-size: clamp(1.6rem, 4vw, 2.3rem); line-height: 1.35 }
h2 { font-size: 1.22rem }
p, dt, .meta { color: #465f6e; font-size: .9rem }
.kicker, dt, .id { font-weight: 700 }
.kicker { letter-spacing: .14em; color: #006b60; margin-bottom: .35rem }
.note { margin: .75rem 0 1.5rem }
article {
  margin: 1rem 0; padding: clamp(1rem, 3vw, 1.6rem);
  border: 1px solid #d6e0e4; border-radius: .85rem; background: white;
  box-shadow: 0 .2rem .6rem #19374308;
}
.id { background: #17394b; color: white; padding: .1rem .6rem; border-radius: .35rem }
.meta { display: flex; gap: .25rem 1.5rem; flex-wrap: wrap; margin: .6rem 0 1rem }
dl { display: grid; gap: 1rem; grid-template-columns: 1fr 1fr 1.4fr }
dl > div, .meta > span { min-width: 0 }
dd, .meta span, h1, h2, .id, .source, header p { white-space: pre-line }
.status { background: #f2f6f8; border-radius: .5rem; overflow: hidden; gap: 0; font-weight: 600 }
.status div { padding: .8rem 1rem }
.next { background: #def4ee; border-left: .25rem solid #008273; color: #074e47 }
.next dt { color: inherit }
.record { margin-top: 1rem; grid-template-columns: 1fr 1.4fr 1fr }
.record dd { font-size: .95rem }
.source { border-top: 1px solid #dce4e7; margin-top: 1rem; padding-top: .65rem }
@media (max-width: 45rem) {
  dl, .record { grid-template-columns: 100% }
  .status div { padding: .65rem .8rem }
  .meta { display: grid; gap: .25rem }
}
`;

function card(item: Required<DashboardItem>) {
  return `<article>
  <div class="heading"><span class="id">${item.id}</span><h2>${item.title}</h2></div>
  <div class="meta"><span>担当　${item.owner}</span><span>対象版・試行　${item.revision}</span></div>
  <dl class="status">
    <div><dt>担当の現況・停止理由</dt><dd>${item.stage}</dd></div>
    <div><dt>統括の受入記録</dt><dd>${item.acceptance}</dd></div>
    <div class="next"><dt>次の判断</dt><dd>${item.next}</dd></div>
  </dl>
  <dl class="record">
    <div><dt>レビューの経過・検証</dt><dd>${item.review}</dd></div>
    <div><dt>修正理由・統括の判断・顧問の助言</dt><dd>${item.decision}</dd></div>
    <div><dt>利用量・欠測</dt><dd>${item.usage}</dd></div>
  </dl>
  <p class="source">出典　${item.source}</p>
</article>`;
}

export function renderDashboard(data: unknown, mode: '手動更新' | '自動更新' | '取得時点' = '手動更新') {
  const { title, updatedAt, items } = validate(data);
  if (!['手動更新', '自動更新', '取得時点'].includes(mode)) throw new Error();
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
${mode === '自動更新' ? '<meta http-equiv="refresh" content="10">' : ''}<title>${title}｜開発状況</title>
<style>${style}</style>
</head>
<body>
<main>
<header>
  <div><p class="kicker">開発状況</p><h1>${title}</h1></div>
  <p>${mode}　${updatedAt}</p>
</header>
<p class="note">表示は記載の版・時点に限ります。担当の終了と統括の受入は別です。記録がない欄は「未確認」と表示します。</p>
${items.length ? items.map(card).join('\n') : '<p>表示対象の記録がありません。進捗は未確認です。</p>'}
</main>
</body>
</html>
`;
}
