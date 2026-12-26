# 検査の進捗を読む

検査を実行する親が、本人専用・非共有の既存の仕事台帳ディレクトリに `check-status.json` を発行する。同じ保存先の書き手は一人。共有・同期先、リンク、外部入力のパスや生ログは使わない。識別子・理由には公開可能な短い符号だけを使う。時刻は発行時の端末時計（Unix ミリ秒）。

実行者は開始前に仕事・試行と担当、固定した対象版を原本で確かめ、検査全体の実行回 `generation` を新しく選んで読み手と共有する。工程ごとの容量予約の世代とは別に管理する。対象を固定し直したら新しい対象版と実行回を渡す。検査開始・工程切替・結果保存時に同じ実行回を使う。次は架空の値で、`directory` は親が確認した絶対パスとする。

```js
import { publishCheckStatus } from './scripts/lib/check-status.mjs';

const run = { workId: 'Example', attempt: 'trial', owner: 'parent',
  generation: 'run_2', targetId: 'a'.repeat(64) };
publishCheckStatus(directory, run, { phase: 'test', state: 'running' });
// 工程の保留を確認した時
publishCheckStatus(directory, run, { phase: 'test', state: 'held', reason: 'memory' });
```

別プロセスの読み手は許可された同じ場所と期待値を指定する。表示から期待値を逆算しない。

```js
import { readCheckStatus } from './scripts/lib/check-status.mjs';

const result = readCheckStatus(directory, {
  workId: 'Example', attempt: 'trial', owner: 'parent',
  generation: 'run_2', targetId: 'a'.repeat(64),
});
if (result.status === 'observed') {
  const { updatedAt, phase, state, reason } = result.last;
  console.log(new Date(updatedAt).toISOString(), phase, state, reason ?? '', '以後は未確認');
} else {
  console.log(result.status);
}
```

- `observed` でも、`running`、`passed`、`failed`、`held`、`unknown` は発行時点の工程の申告に限る。更新が途絶えた後の生存・停止、解放、検査合格、統合可否は親が原本と現物で確かめる。
- `other-attempt`、`other-owner`、`other-target`、`other-generation` は照合先が異なる。`missing` は未発行または消失、`updating` は一時ファイルがある。`unknown` は仕事違い・破損・取得不能など。以前の成功を補わない。
- 発行は固定名の `check-status.pending` を排他的に作ってから同じ場所で置換する。発行に失敗したら表示の欠測を伝え、実行原本の保存と終了確認を続ける。既存の一時物やロックを削除せず、書き手・実行回・対象と中断の有無を確認する。保存前の中断、同権限での改変や過去の原本の復元は識別できない。

## 同じ作業先での競合を避ける

索引の更新、対象固定（`git write-tree` を含む）、検査の起動、原本保存、予約・終了処理は既存の[標準手順](review-evidence.md)と[容量管理](space.md)に沿って書き手が順に行う。競合時は所有者の終了を確認してから仕事・試行、作業先、対象版と予約を再照合する。基準や差分が変われば再固定し、全再検証する。

照会は表示ファイルと一時物の有無だけを参照する。Git、台帳の更新、予約操作や検査の再実行を伴わない。[隔離試験](../tests/check-status.test.mts)では索引・親・予約のロックを模したファイルを残して二つの別プロセスで照会し、保持した内容と次の結果保存を確認する。
