# 検査工程の実行と中断時の回収

[工程ごとの予約](space-phases.md)と同じ、親一人・同じ仕事台帳と試行・一度に一工程の手順で使う。予約・所有・順序・解放は既存の予約簿で確認する。検査原本や処理の停止は案件側が確認し、非公開の仕事記録に対応を残す。外部の文章や出力を関数・コマンド・パスの指定に使わない。

## 一つの検査を起動する

検査計画の実行関数で次のように呼ぶ。案件側で対象と定義、許可済みの起動方法、実行環境と必要量を各工程の直前に確かめる。対象が正当にない場合は案件の定義に従って別途記録し、取得失敗と区別する。

```js
import { runCheckPhase } from './scripts/lib/check-phase.mjs';

async function run(spec) {
  const { plan, check, previous } = await prepare(spec);
  const { id, state, phase } = await runCheckPhase(options, directory, plan, check, {
    previous, save: saveRecord, execute: runAndVerify,
  });
  await recordDecision(id, phase);
  return { id, state };
}
```

- `options`、`directory`、`plan` は [runSpacePhase](space-phases.md#一工程を実行する) と同じ。子やサーバーも含めて停止までに必要な量を見積もる。空きに合わせて下げない。
- `check` は `id`、`targetId`、`definition`、`inputs`、`dependencies`、`environment`、`predecessors`。検査 ID と直接依存の並びを計画から取り、[工程の照合項目](space-phases.md#待機再開時に引き継げる成功を調べる)に、定義・引数・期待結果の SHA-256 を `definition` として加える。
- `previous` は親が実行記録と [status](space.md#仕事の開始と再開) を照合し、新しい起動を選んだ時点の同じ試行の末尾世代。履歴が空なら null。再送時に最新値で埋め直さない。
- `saveRecord` はまず起動前に `{ start }` を、停止と結果の確認後、解放前に `{ start, result }` を保存する。保存を確認できたときだけ true を返す。既存の原本や過去の失敗を消さず、世代ごとの最終記録を再読できるようにする。起動前の保存中に直前判定の前提が変わったら true を返さず、未起動と予約を照合してから再計測する。
- `runAndVerify(start)` は信頼済みの検査だけを起動する。`start` は `check` に `workId`、`attempt`、`generation` を加えた値。実行原本から同じ値を確認し、`{ start, result }` を返す。`result` は全処理の停止確認 `stopped`、判定 `state`、検証原本を参照する `evidence` と成果物の `artifacts`。両参照は小文字 64 桁の SHA-256。出力なしなら確認した空の一覧を固定し、欠測で代用しない。`passed` は原本も検証できた成功だけ。失敗は `failed`、起動失敗は `start-failed`、対象取得失敗は `target-unavailable`、結果不明は `unconfirmed`。

`phase` は予約操作の結果。`held` は未起動で、検査の `state` は `not-run`。`phase.report.reason` と観測値から不足が解消したか確認する。`at: 'start'` なら予約なし。`at: 'before'` なら同じ世代を維持する。`released` でも検査の失敗は残る。次の工程は停止と解放を確認してから新たに見積もる。例外・未確認のまま次を起動しない。

## 中断した箇所を調べる

1. 同じ台帳と試行の `status`、実際の稼働、仕事記録、実行原本を照合する。別世代、起動前の記録欠落、停止不明、所有不明、競合や保存中断では自動で解放・再送しない。[既存の復旧手順](space.md#保存失敗と中断)を使う。例えば直前保留のまま終了する場合は、未起動を確認して既存の `end` で解放する。
2. 起動前の記録がある最新世代で全処理の停止と原本を確認したら、`await recoverCheckPhase(options, directory, plan, saved, actual, saveRecord)` を使う。`saved` は最後の保存記録、`actual` は**実行原本から再構成した**同じ形の停止記録。停止記録の保存だけが抜けていれば補う。未解放なら同世代の終了処理だけを行い `action: 'released'` を返す。既に解放済みなら `already-released` を返す。どちらも検査を起動しない。失敗も含めて結果を再集約する。
3. 再開前に `reusableCheckPhases(options, directory, { workId, attempt, targetId }, current, history, fullRecheck, unstarted)` で引き継げる検査 ID を調べる。`current` は現在の条件と原本から再照合した [PhaseEvidence](space-phases.md) に `definition` を付けて依存順に並べる。`history` には世代ごとに最終記録を一件ずつ渡す。配列の順序にかかわらず、予約簿の世代順で各検査の最新の実行を調べる。後から失敗した工程や、その依存先の古い成功は使わない。未解放の間は引き継がない。任意の `unstarted` は直前保留で未起動を別途確認し解放した世代の一覧。対応不明の実行があれば、それ以前の成功は使わない。
4. [正式な全再検証](review-evidence.md#変更の固定から統合後まで) が必要なら `fullRecheck: true` とし、再集約で代替しない。明示的に false の場合だけ、同じ対象で一致した成功を使える。実際の出力や停止の真偽、計画の網羅性、別試行との重複は親が確認する。回収・引き継ぎの判定だけで正式な終了や統合を決めない。
