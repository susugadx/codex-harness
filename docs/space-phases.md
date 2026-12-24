# 工程ごとの予約と検査の引き継ぎ

[容量管理](space.md)の開始・終了確認、予約簿、台帳と同じ固定版を使う。たとえばビルド、業務試験、DB 試験で必要な追加メモリが異なり、各工程の終了を確認できるなら分けて予約する。動かしたままにするサーバーや子プロセスがある場合は、その分も終了まで予約を維持する。余力に合わせて見積もりを切り下げない。

## 一工程を実行する

親が一人で、既存の試行に対して一工程ずつ操作する。下記は固定版のルートから使う Node.js の例。親が台帳の絶対パス `directory`、余裕を含む追加ピークの見積もり `estimate`、実行と記録を担う信頼済みの関数 `runBuild` を用意する。外部入力をコマンド・パス・関数として使わない。

```js
import { spaceRoot } from './scripts/lib/space-book.mjs';
import { runSpacePhase } from './scripts/lib/space-phases.mjs';

const plan = {
  workId: 'Sample', attempt: 'build', drive: 'C', system: 'windows',
  bytes: estimate.diskBytes, memoryBytes: estimate.memoryBytes,
};
const result = await runSpacePhase({ root: spaceRoot() }, directory, plan, async generation => {
  // runBuild が起動前に世代と工程を記録し、その実行の終了と検査原本を照合する。
  const report = await runBuild(generation);
  return {
    generation: report.generation,
    stopped: report.allStopped === true,
    success: report.exit === 0 && report.verified === true,
  };
});
```

`start` と同世代の `before` がともに通ったときだけ関数を一度呼ぶ。実行中は予約簿や台帳をロックし続けない。WSL では `system: 'wsl'` を指定し、`plan.observeGuest` に[対象側の観測](space.md#判断と-wsl)を毎回取り直す同期関数を渡す。開始・直前・解放時に呼ばれる。

| 結果 | 親が確認すること |
| --- | --- |
| `state: 'held'` | 処理は未起動。`report` で原因を確認。`at: 'start'` なら予約なし。`at: 'before'` なら `generation` の予約を維持。 |
| `state: 'released'` | 同じ世代の `stopped: true` を受け、`end` に成功。`after` は解放後の観測。検査で失敗しても停止済みなら解放できるが、`success: false` を依存先の成功条件に使わない。 |
| `state: 'unconfirmed'` | 世代不一致または停止未確認。予約を維持。 |
| 例外・応答なし | 例えば終了応答が届かない場合、保存や解放の成否も断定しない。自動再送しない。 |

親は仕事記録と実際の稼働を照合し、解放を確認してから次の工程を改めて見積もり、同じ API で再計測・予約する。一度解放した後の呼び出しは新しい実行になる。別の試行や別の親からの重複起動、申告の真偽は自動判定できない。

未解放・中断・競合時は[既存の復帰手順](space.md#仕事の開始と再開)で `status`、仕事・試行・世代、実行原本と停止状況を照合する。既存世代を続ける場合は手動で `resume`、新たに起動する直前に `before` を通す。既に動いているものを起動し直さない。所有・停止が不明なら後続も停止を推定して `end` しない。保存中断時は[予約簿の復旧条件](space.md#保存失敗と中断)を守る。

## 待機・再開時に引き継げる成功を調べる

親が仕事記録・検証原本と現物を照合して、工程ごとに次を用意する。予約簿の形式は変えない。

- `current` は再照合した値。工程の `id` は試行 ID と同じ書式で一覧内で一意。`generation` はその工程の最新の予約世代。検査対象 `targetId`、入力データ `inputs`、依存関係 `dependencies`、実行環境 `environment`、自工程の成果物 `artifacts`、検証原本 `evidence` はそれぞれ小文字 64 桁の SHA-256。検査内容・実行条件・対象の対応も固定し、出力なしなら確認した空の一覧を固定する。欠測を空の一覧で埋めない。
- `current.predecessors` は直接依存する各工程の `{ id, artifacts }` を決まった順で並べた配列。依存なしなら `[]`。
- `saved` は同じ項目を実行時に記録した値に、当時の `state` と `success` を含めたもの。最新の試行に結び付ける。後の失敗や結果不明を過去の成功で補わない。確認できなければ `saved` を省く。

```js
import { reusablePhases } from './scripts/lib/space-phases.mjs';

const reusable = reusablePhases([
  { current: buildNow, saved: buildRecord },
  { current: dbNow, saved: dbRecord },
], fullRecheck);
```

[正式な全再検証](review-evidence.md#変更の固定から統合後まで)が必要なら `fullRecheck` に `true` を渡す。明示的な `false` のときだけ依存順に比較し、解放済み・成功・全項目一致の工程 ID を返す。世代が複数工程に重複したらそのすべてを外す。前工程が引き継げないか、参照した成果物と一致しなければ、その出力に依存する後続も再検査する。例えば DB 試験の原本のみが失われ、ビルドの条件と出力が一致すれば、ビルドは引き継げる。

この関数はファイルや予約簿を読まない。照合漏れ、順序や ID の不備、例外があれば親が原本を確認し、不明な結果を使わない。引き継ぎの判定は開始許可や正式な終了判定を代替しない。
