import { renderDashboard, type DashboardItem } from './dashboard.mjs';
import { ledgerRecord, list, validId } from './work-trials.mjs';

const sources = ['orca', 'github', 'work'] as const;
type Source = typeof sources[number];
const labels = { orca: 'Orca', github: 'GitHub', work: '仕事記録', previous: '前回の保留' };
const holds = ['stop', 'hold'] as const;
type Hold = typeof holds[number];
const releases = { stop: 'userReleased', hold: 'resolved' } as const;
const states = {
  stop: '本人停止', hold: '保留', completed: '担当終了', accepted: '統括受入',
  merged: '統合', deployed: '配布', userReleased: '本人解除の報告', resolved: '保留解消の報告',
};
type State = keyof typeof states;
const knownState = (value: unknown): value is State => typeof value === 'string' && Object.hasOwn(states, value);

interface Item {
  scope: string;
  revision: string;
  id: string;
  reports: Map<Source | 'previous', Set<State>>;
  stop: Block;
  hold: Block;
}
interface Block {
  previous: Set<number>;
  releases: Set<number>;
}

function fields(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  if (!ledgerRecord(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error();
}

function order(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error();
  return value;
}

function add(items: Map<string, Item>, source: Source | 'previous', row: unknown) {
  fields(row, ['project', 'workId', 'revision', 'id', 'state', 'order']);
  const { project, workId, revision, id, state } = row;
  if (!validId(project) || !validId(workId) || !validId(revision) || !validId(id) || !knownState(state)) throw new Error();
  const scope = project + '/' + workId;
  const key = scope + '/' + revision + '/' + id;
  let item = items.get(key);
  if (!item) {
    const block = (): Block => ({ previous: new Set(), releases: new Set() });
    item = { scope, revision, id, reports: new Map(), stop: block(), hold: block() };
    items.set(key, item);
  }

  // 比較する順序は、親が仕事記録で照合した前回の保留と今回の明示的な解除だけ。
  if (source === 'previous') {
    if (state !== 'stop' && state !== 'hold') throw new Error();
    item[state].previous.add(order(row.order));
  } else if (state === releases.stop || state === releases.hold) {
    if (source !== 'work') throw new Error();
    item[state === releases.stop ? 'stop' : 'hold'].releases.add(order(row.order));
  } else if (Object.hasOwn(row, 'order')) throw new Error();
  const report = item.reports.get(source) ?? new Set<State>();
  report.add(state);
  item.reports.set(source, report);
  return key;
}

function assess(item: Item, complete: boolean) {
  const reported = (state: State) => sources.some(source => item.reports.get(source)?.has(state));
  const orca = item.reports.get('orca');
  const github = item.reports.get('github');
  const differs = orca && github && (orca.size !== github.size || [...orca].some(state => !github.has(state)));
  const stage: string[] = [];
  const pending = new Set<Hold>();
  for (const kind of holds) {
    const { previous, releases } = item[kind];
    const current = reported(kind);
    if (!previous.size && !current) {
      if (releases.size) stage.push('解除対象が前回の保留と未照合');
      continue;
    }
    const name = states[kind];
    const [before] = previous;
    const [after] = releases;
    if (complete && !current && previous.size === 1 && releases.size === 1 && after > before) {
      stage.push(name + 'の解消を記録');
    } else {
      pending.add(kind);
      const reason = releases.size || previous.size > 1 ? '（競合・解除条件を要照合）' :
        current ? '' : '（前回から継続・解消未確認）';
      stage.push(name + reason);
    }
  }
  if (reported('completed')) stage.push(states.completed);
  const source = Array.from(item.reports, ([origin, report]) =>
    labels[origin] + '（' + [...report].sort().map(state => states[state]).join('、') + '）').join('、');
  return { item, stage: stage.join('\n'), pending, reported, differs, source };
}

export function renderPatrol(input: unknown) {
  fields(input, ['updatedAt', 'previous', ...sources]);
  if (typeof input.updatedAt !== 'string' || !input.updatedAt.trim() || !list(input.previous)) throw new Error();
  const items = new Map<string, Item>();
  for (const row of input.previous) add(items, 'previous', row);
  let complete = true;
  const summary = sources.map(source => {
    const data = input[source];
    const label = labels[source] + ' ';
    if (data === undefined) {
      complete = false;
      return label + '未取得';
    }
    fields(data, ['status', 'items']);
    const { status, items: rows } = data;
    if (!list(rows)) throw new Error();
    if (status !== 'complete') complete = false;
    if (status === 'failed' && !rows.length) return label + '取得失敗';
    if (status !== 'complete' && status !== 'partial') throw new Error();
    const count = new Set(rows.map(row => add(items, source, row))).size;
    if (status === 'partial') return label + '部分取得' + (count ? '（確認分' + count + '件）' : '');
    return label + '取得成功' + count + '件';
  });

  // 別項目・別版の保留も同じ仕事の判断に残す。配列の最後の通知で上書きしない。
  const rows = Array.from(items.values(), item => assess(item, complete));
  const stopped = new Set(rows.filter(r => r.pending.has('stop')).map(r => r.item.scope));
  const held = new Set(rows.filter(r => r.pending.has('hold')).map(r => r.item.scope));
  const cards = rows.map(({ item, stage, reported, differs, source }): DashboardItem => {
    const { scope, id, revision } = item;
    const next = stopped.has(scope) ? '本人の明示的な解除を統括が確認するまで停止' :
      held.has(scope) ? '統括が保留の根拠と解消条件を照合' :
      !complete ? '統括が不足分を再取得' : '統括が最新の指示・原本と次の操作を照合';
    return {
      id, title: scope, revision, stage, owner: '', source,
      next: next + (differs ? '\n統括が Orca と GitHub の報告の差を照合' : ''),
      acceptance: reported('accepted') ? '統括受入済み' : '',
      decision: '統合 ' + (reported('merged') ? '済み' : '未確認') +
        '\n配布 ' + (reported('deployed') ? '済み' : '未確認'),
    };
  });
  return renderDashboard({
    title: '非公開の巡回結果', updatedAt: input.updatedAt + '\n' + summary.join(' ／ ') +
      (complete ? '' : '\n統括が不足分を再取得'), items: cards,
  }, '取得時点');
}
