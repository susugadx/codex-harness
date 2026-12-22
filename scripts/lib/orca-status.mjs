import { isDeepStrictEqual } from 'node:util';
import { finish, reviewModeOf } from './work.mjs';
import { currentDependencies, digest, latestTrials, validId, validTrialRole, validTrialState } from './work-trials.mjs';

// 表示対象は選択した Run 全体。会話、タスク名、端末名、失敗メッセージは使わない。
const phases = new Map([
  ['pending', '待機'], ['ready', 'Orca 側の準備完了'], ['dispatched', '担当に割当済み'],
  ['completed', '担当終了'], ['failed', '失敗'], ['cancelled', '取消'],
  ['blocked', '保留'], ['running', '実行中'],
]);

function requireValue(ok) {
  if (!ok) throw new Error('invalid dashboard data');
}

const taskId = id => validId(id) && id.startsWith('task_');
const unknown = (id, title, next) => ({ id, title, owner: '統括', stage: '取得不能・未確認',
  next, revision: '未確認', source: '対応する記録なし' });

function taskItems(runId, result) {
  requireValue(result.runId === runId && Array.isArray(result.tasks));
  const tasks = new Map(result.tasks.map(t => [t.id, t]));
  requireValue(tasks.size === result.tasks.length);
  if (!tasks.size) return [{ id: 'Orca', title: 'タスク', owner: '未割当', stage: '取得時点でタスク0件',
    next: 'Run の作業予定を確認', revision: '該当なし', source: 'Orca ' + runId }];
  return result.tasks.map(({ id, status, deps, dispatchId }) => {
    requireValue(taskId(id));
    const links = deps == null ? [] : typeof deps === 'string' ? JSON.parse(deps) : deps;
    requireValue(Array.isArray(links) && links.every(taskId));
    const waiting = links.filter(dep => tasks.get(dep)?.status !== 'completed');
    const assigned = status === 'dispatched' && validId(dispatchId) && dispatchId.startsWith('ctx_');
    const pending = waiting.length ? '。未完了・未取得の依存先 ' + waiting.join('、') : '';
    return {
      id, title: links.length ? '先行 ' + links.join('、') : 'Orca タスク',
      owner: assigned ? 'Worker' : '担当未確認', revision: assigned ? dispatchId : '割当履歴は未確認',
      stage: (phases.get(status) ?? '状態未確認') + pending,
      next: waiting.length ? '先行タスクと最新の条件を照合' :
        status === 'completed' ? '報告と成果を統括が照合' : 'Orca で進行と停止理由を確認',
      source: 'Orca ' + runId,
    };
  });
}

function trialItems(work, targetId) {
  const mode = reviewModeOf(work);
  requireValue(mode && Array.isArray(work.attempts));
  const ids = new Set();
  for (const a of work.attempts) {
    requireValue(validId(a.id) && !ids.has(a.id) && validId(a.task) && validTrialState(a.state) &&
      validTrialRole(mode, a.role) && Array.isArray(a.dependsOn) && a.dependsOn.every(validId));
    ids.add(a.id);
  }
  const latest = latestTrials(work.attempts);
  // 対象の省略は照合なしを意味する。欠測時はどの検査にも一致させない。
  const target = digest(targetId) ? targetId : Symbol('対象版未確認');
  const current = currentDependencies(work.attempts, latest, target);
  const states = { running: '未回収', stopped: '停止', failed: '失敗', completed: '回収済み' };
  return [...latest.values()].map(a => {
    const stale = a.state === 'completed' && !current.has(a.id);
    return {
      id: a.id, title: a.task, owner: a.role, revision: '試行 ' + a.id,
      stage: stale ? '回収済み・依存または対象版の再確認が必要' : states[a.state],
      next: stale ? '依存元の現行版で再確認' : current.has(a.id) ? '検査原本と照合' : '統括が回収状況を確認',
      source: '共通台帳' + (a.dependsOn.length ? '　依存 ' + a.dependsOn.join('、') : ''),
    };
  });
}

// 終了判定を作り直さず、同じ台帳・版・検査回の入力を正規の finish で再計算する。
function reviewItem(work, current, record) {
  const { input, reviewRound } = record;
  requireValue(Number.isSafeInteger(reviewRound) && reviewRound > 0 && reviewRound === current.reviewRound &&
    digest(current.targetId) && input.targetId === current.targetId && isDeepStrictEqual(work, input.work) &&
    current.head === (input.reviews?.head ?? null));
  const { status, problems, findingSummary } = finish({ ...input, work });
  const { sourceStatus, bySource, total, fixed, accepted, unresolved } = findingSummary;
  const blockers = ['検証対象と最新 HEAD の対応不足', '最新 HEAD の必須 CI 未確認',
    '最新対象の必須テスト不足', '編集予約と固定対象の照合不足', '過去の未解決所見一覧なし']
    .filter(reason => problems.includes(reason));
  const labels = { 'not-run': '未実施', incomplete: '検査不十分', unavailable: '取得不能' };
  const lines = Object.entries(sourceStatus).filter(([, state]) => state !== 'not-applicable')
    .map(([source, state]) => source + '　' + (state === 'complete' ? bySource[source] + '件' : labels[state]));
  if (total) lines.push(`所見（過去分含む）${total}件　修正済み${fixed}件　受容${accepted}件　未解決${unresolved.length}件`);
  return { id: '検査', title: '第' + reviewRound + '回', stage: [status, ...blockers].join('\n'), owner: '統括',
    next: '必須検査・所見の採否と受入を確認', revision: current.targetId.slice(0, 12), review: lines.join('\n'),
    source: '共通台帳と検査入力・finish' };
}

// 一方の取得失敗を他方の結果で補わない。前回の成功は保存しない。
export function statusItems({ runId, workId, start }, { run, work, current, record }) {
  const items = [];
  try { items.push(...taskItems(runId, run)); }
  catch { items.push(unknown('Orca', 'タスク', 'Run と接続を確認')); }
  try {
    requireValue(work.workId === workId && work.start === start);
    items.push(...trialItems(work, current?.targetId));
  } catch {
    items.push(unknown('台帳', '試行', '仕事 ID と開始時点を確認'));
    work = null;
  }
  let item;
  try {
    requireValue(work);
    item = reviewItem(work, current, record);
  }
  catch { item = unknown('検査', 'レビュー', '台帳・対象版・検査回と入力を照合'); }
  if (current?.hold != null) {
    item.stage = new Map([['user', '本人の停止指示'], ['design', '統括が設計を再評価中'],
      ['approval', '承認待ち']]).get(current.hold) ?? '停止理由を確認';
    item.next = current.hold === 'user' ? '本人の明示的な再開を待つ' : '統括が再開条件を確認';
  }
  items.push(item);
  return items;
}
