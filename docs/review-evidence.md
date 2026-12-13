# 4経路の所見をまとめて終了判定する

[finish](../scripts/lib/work.mjs) に `reviews` を渡すと、QA・独立レビュー・ローカル・Cloud の原所見を同じ処置一覧で照合する。必須テスト、独立した両担当の全体検査と追加 task、依存関係、未回収、`outstanding` の停止条件はそのまま適用する。合格後も本人の受け入れや統合条件の確認が残る。

## 使い方

1. 親が原文と履歴を保存し、[現行手順](../README.md#所見の処置と終了判定)で帰属と完全性を確認する。原文ごとに一意の `rawRef` を付ける。同じファイルの別応答はターンや節まで区別する。原文の指摘数を `count` に、原文順の所見を `findings` に記録する。件数は一覧とは別に原文と照合する。未取得を空配列で補わない。
2. commit 前は `reviews: { local, previous }` で所見参照を取り出せる。PR HEAD・Cloud・CI が未確定の間は `blocked` となり、処置の確定はできない。この段階で修正する場合も、原文と処置の根拠を保存し、暫定集計の `carryForward` を次の対象へ引き継ぐ。
3. 最新 HEAD との対応と外部結果を加え、`findingDispositions: []` で一度集計する。`findingSummary.items` の各 `finding` を処置にそのまま使える。未処置や Cloud・CI 待ちはこの段階で保留になる。
4. 根拠と必要な追補をそろえた処置を渡し、再び判定する。原文、処置、追補、結果を親の仕事記録に保存する。次の検査では前回の `findingSummary.carryForward`（未解決の `unresolved` と受容した残存不具合、およびそれらと重複関係でつながる元所見・重複所見）を `reviews.previous` に渡す。取得失敗や件数不一致などの未解決事項は復旧まで `outstanding` にも残す。

```js
// work・tests・requiredTests・outstanding は従来の入力。roles は下表の項目を加えた最新の全応答。
const input = {
  work, targetId, tests, requiredTests, roles, outstanding,
  reviews: {
    head, mapping: { targetId, head, evidence: commitCheckRef },
    local, cloud, ci: { head, passed: allRequiredCiPassed, evidence: ciRef },
    previous: previousCarryForward  // 過去の持ち越しがないと確認できた場合だけ []
  },
  findingDispositions: []
};
const pending = finish(input);
const refs = pending.findingSummary.items.map(item => item.finding);
// refs の各要素を処置の finding に採用。確認済みの写しは確認時に保存しておく。
const result = finish({ ...input, findingDispositions: savedDecisions });
```

## 検査入力

| 入力 | 親が準備する証拠 |
| --- | --- |
| `head` と `mapping` | 最新 PR HEAD の小文字40桁 SHA と、検証時の対象 ID からその HEAD までの[照合記録](../README.md#コミット前後の照合)。検証時の ID は書き換えない |
| `roles` | 最新の各試行に対する従来の応答に `rawRef` と `count` を加える。各所見は `severity`（major / minor）、`location`、`condition`、`cause`。場所・成立条件を含む所見参照を処置と追補に使い、訂正時は元の応答と照合し直す。古い応答は別に保存する |
| `local` と `cloud` の共通項目 | `workId, targetId, rawRef, verified: true, readOk: true, complete: true, count, findings`。各所見は `severity`（P0〜P3 または major / minor）と `cause`。原文の重大度を維持する |
| `local` の追加項目 | `model: 'gpt-6.2-sol', effort: 'high', fullInput: true, exit: 0`。読み取り専用で全差分を検査した実行と最終応答を照合する |
| `cloud` の追加項目 | 結果が対象にした `head`、`thorough: true`、実行時の有効設定の根拠 `settingRef`。受付だけでは完了にしない |
| `ci` | 必須 CI の対象 `head`、全件成功を示す `passed: true` と根拠 `evidence` |
| `previous` | 同じ仕事の前回の `carryForward`。受容や重複関係が落ちるため `unresolved` だけに絞らない。ゼロ件でも `[]`。前回と同じ参照は一度だけ数え、過去の QA・独立は台帳の元試行とも照合する |

`cause` は親が根拠に沿って付ける原因の識別子または短い説明。同じ原因だけでは所見をまとめない。`rawRef` は前後に空白のない固定の参照とし、同じ原文の内容や順番を変更しない。持ち越しを含む別原文や追補への参照の使い回しを避ける。個別の処置を評価する前に、検査・対象対応・原文・処置一覧に不整合や未完了（`outstanding` を含む）がある場合は、処置を確定せず読み取れた所見を残す。仕事・対象・経路（担当試行または Cloud の報告 HEAD）・原文位置・重大度を特定できる検査結果は、旧版や原因等の転記不足でも保持する。転記不足や矛盾は原文で訂正してから再判定する。帰属不能な入力は親が原文を保全し、復旧まで `outstanding` に残す。同じ HEAD の同一 Cloud 所見が今回も確認できた場合は今回の検証 ID で処置を取り直す。照合は親が渡した記録の間で行う。原文を開く処理、GitHub への問い合わせ、過去記録の探索、台帳への自動保存は行わない。引き継ぎ元を省いて空配列にしたことや、原文と異なる件数の申告までは検出できない。

### 旧形式から切り替えるとき

前回の `carryForward` がない場合は、保存した原文・処置・台帳から[手順4](#使い方)と同じ範囲を復元する。未解決所見と受容した残存不具合は単独でも必ず含め、重複関係があればつながる元所見・重複所見もすべて含める。旧形式の参照をそのまま使わず、次の項目で `previous` の各参照を復元する。

- 共通は `source, workId, targetId, rawRef, number, severity, cause`。元の対象 ID と原文順の番号（1始まり）を使う。
- `source` が `harness-qa` / `harness-reviewer` なら元の `attemptId, location, condition` を加えて台帳と照合する。`local-review` は共通項目のみ、`cloud-review` は当時の報告 `head` を加える。

復元不能や引き継ぎ漏れの疑いは `outstanding` に残し、解消まで保留する。引き継ぎがないと確認できたときだけ `[]` で開始する。

## 処置と追補

- 処置は `finding` に加えて `status, action, requirement, condition, impact, evidence, decidedBy` を必須とする。確認済みの反証・見送り・受容・重複は `non-blocking` と `refute / defer / accept / duplicate` の組み合わせ。受容には `remainingImpact` を残す。処置済みの受容も次の検査で保存した処置と残存影響を照合し、対象変更時は再検証と独立確認を取り直す。修正確認後は持ち越さない。`fix-required` と `pending` は保留する。
- major、P0〜P2 の非ブロッカー判断と、重大度を問わず受容には、`confirmation: { decision, attemptId, agent, confirmed: true, evidence }` を添える。`decision` は確認時の処置全体（`confirmation` を除く）の独立した写し。変更時は再確認する。判断者と異なる最新の有効な独立担当の試行・担当 ID、確認結果、原文とは別の追補参照と写しを照合する。判定時に写しを作り直さない。
- `duplicateOf` は同じ原因の処置済み原所見を直接指す。重複の連鎖・循環、修正済みの別対象の所見（Cloud 同士では異なる報告 HEAD も含む）で再発を閉じる処置は無効。追補が必要な重複では元の処置の写し `confirmation.originalDecision`（追補を除く）も照合し、元の処置が変われば重複側も再確認する。
- 旧対象の未解決所見と必要な重複元は元の参照を維持する。重複関係とそれぞれの処置も保存し、再検証して渡す。今回の対象で再検証し、処置に `verifiedTargetId` と再検証の根拠を記録する。旧 HEAD の Cloud 所見は、対象 ID が同じでも必ず最新の `verifiedHead` と `verifiedTargetId` の両方で再検証する。どの経路でも、任意で付けた再検証 ID や HEAD も最新のものと照合する。修正を確認した場合は `action: 'fix', status: 'fixed'`。同じ対象の再検査で再掲されなかっただけでは修正済みにできない。Cloud 所見は重複元の修正に依拠する場合も、検証 ID と報告 HEAD が両方変わっていることを必要とする。

## 結果の読み方

`findingSummary.bySource` は最新の各経路の件数。未取得や不完全な経路は `null`。`total` は帰属できた原所見と持ち越しの合計で、重複元と重複先を別々に数える。`items` は元の参照、持ち越し、採否、解決の成否と重複先を保持する。`nonBlocking` の内数が `accepted` と `deferred`。旧対象での所見の修正確認は `fixed` に分ける。

| outcome | 意味 |
| --- | --- |
| `blocked` | 未完了・判断待ち。`problems` を確認する。読み取れた件数が0でも指摘ゼロとは報告しない |
| `zero` | 必須検査がそろい、持ち越しを含めて指摘ゼロ |
| `justified` | 所見があり、全件に有効な処置と根拠がそろって進行可能 |

[回帰試験](../tests/review-evidence.test.mjs)の V76 相当例では、QA・独立・Cloud が各0件でローカル P2 が3件。追補がそろうと `total: 3, nonBlocking: 3, deferred: 2, outcome: 'justified'` となる。

`reviews` 自体を省略した呼び出しは従来の集計・返却形式を維持する。旧方式の外部検査と過去所見は従来どおり親が照合する。新方式の利用中は `reviews` を毎回渡す。台帳に外部レビュー用の担当や観測項目を追加する必要はない。
