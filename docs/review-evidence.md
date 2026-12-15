# 仕事ごとにレビュー経路を固定して終了判定する

[finish](../scripts/lib/work.mjs) は台帳の `reviewMode` で必須経路を決める。どちらの方式でも必須テスト、依存関係、未回収、`outstanding`、最新 HEAD との対応、必要な CI と全所見の処置を照合する。合格後も本人の受け入れや統合条件の確認が残る。

- `newWork('release', { reviewMode: 'two-source' })` はローカルと Cloud の2経路。新規 GitHub 案件ではこの指定を標準とする。QA・独立レビューは予約せず、`roles` は省略する。親が自動テストと利用入口で正常・異常・反例を確認する。[観測](team-observation.md)には親が照合した最新回の保存一組を使う。
- `four-source` は従来の4経路。案件で4経路が必須なら開始時に `reviewMode: 'four-source'` を指定する。作成時の方式指定省略と、方式が記録されていない旧台帳にはこちらを適用する。QA・独立レビューの全体検査と追加 task、独立性、追補の要件を維持する。未取得や役の欠落を理由に2経路に切り替えない。

同じ仕事の途中で方式を変更しない。`newWork`、`readLedger`、`updateLedger` の戻り値をそのまま利用すると、予約・終了判定で方式の書き換えを検知する。不一致の間は保留し、所見の持ち越しと検査実績の範囲は元の方式で照合する。`updateLedger` は保存時に元台帳と照合し、方式欄の追加・削除も拒否する。別に作った写しや外部入力の来歴はそれだけでは判別できない。親が仕事 ID と元台帳の方式を照合する。旧台帳・過去の原文と処置はそのまま保存し、再開時は当時の方式で照合する。両方式の[正常例と失敗例](../tests/review-mode.test.mjs)を参照。

2経路の台帳に登録する役は `parent`、`worker`、`explorer` に限る。対象外の役や不明な役が混入したら追加予約と完了を止める。担当の検査応答が混在する場合も完了を保留する。

台帳に帰属できる原所見は `carryForward` に残し、その役を検査実績に加えない。試行や対象の ID に形式不備があっても、保全した原所見は再投入で落とさない。試行を取り除いた後も混在した持ち越しだけでは処置できない。親が原文・対象と元の仕事を照合し、正しい仕事に所見を戻して処置と移管先を記録する。帰属や処置の確認が済むまで `outstanding` に残す。

## 使い方

1. 親が原文と履歴を保存し、[現行手順](../README.md#所見の処置と終了判定)で帰属と完全性を確認する。原文ごとに一意の `rawRef` を付ける。同じファイルの別応答はターンや節まで区別する。原文の指摘数を `count` に、原文順の所見を `findings` に記録する。件数は一覧とは別に原文と照合する。未取得を空配列で補わない。
2. commit 前は `reviews: { local, previous }` で所見参照を取り出せる。PR HEAD・Cloud・CI が未確定の間は `blocked` となり、処置の確定はできない。この段階で修正する場合も、原文と処置の根拠を保存し、暫定集計の `carryForward` を次の対象へ引き継ぐ。
3. 最新 HEAD との対応と外部結果を加え、`findingDispositions: []` で一度集計する。`findingSummary.items` の各 `finding` を処置にそのまま使える。未処置や Cloud・CI 待ちはこの段階で保留になる。
4. 根拠と必要な追補をそろえた処置を渡し、再び判定する。原文、処置、追補、結果を親の仕事記録に保存する。次の検査では前回の `findingSummary.carryForward`（未解決の `unresolved` と受容した残存不具合、およびそれらと重複関係でつながる元所見・重複所見）を `reviews.previous` に渡す。取得失敗や件数不一致などの未解決事項は復旧まで `outstanding` にも残す。

```js
const input = {
  work, targetId, tests, requiredTests, outstanding,
  ...(work.reviewMode !== 'two-source' && { roles }), // 4経路では最新の全担当応答を渡す
  reviews: {
    head, mapping: { targetId, head, evidence: commitCheckRef },
    local, cloud, ci: { head, passed: allRequiredCiPassed, evidence: ciRef },
    previous: previousCarryForward  // 過去の持ち越しがないと確認できた場合だけ []
  },
  findingDispositions: []
};
const pending = finish(input);
// 原文と照合した時点で各 finding とその理由を一緒に保存する。
// 必要な追補を確認した後、保存した組を順序にかかわらずそのまま渡す。
const result = finish({ ...input, findingDispositions: savedDecisions });
```

### 所見と理由の対応

原文内の `number` は1始まりで、別の原文にも同じ番号がある。`items` や `carryForward` の並びは処置の記録順とは限らない。原文の対象・経路・`rawRef`・番号・内容を確かめ、`finding` 全体を理由・実験・正常対照と一組で保存する。配列の添字や原因名で別表の理由を割り当てない。持ち越しや再集計でも組を保ち、追補は確認時の写しを使う。

例えば旧版の修正と今回の見送りがどちらも第1所見なら、[順序を入れ替えた例](../tests/review-mode.test.mjs)のように、各原文に対応する処置を結果の `items` で確かめる。`finish` は参照と追補の一致を検査する。初めから別件の理由を付けて追補まで作ると、自由記述の誤りは検出できない。件数や終了判定が同じでも、対応が不明なら `outstanding` に残す。訂正時は元記録を保持し、原文ごとの新旧対応、根拠、必要な再確認と再判定の結果を別に残す。

## 検査入力

| 入力 | 親が準備する証拠 |
| --- | --- |
| `head` と `mapping` | 最新 PR HEAD の小文字40桁 SHA と、検証時の対象 ID からその HEAD までの[照合記録](../README.md#コミット前後の照合)。検証時の ID は書き換えない |
| `roles` | 最新の各試行に対する従来の応答に `rawRef` と `count` を加える。各所見は `severity`（major / minor）、`location`、`condition`、`cause`。場所・成立条件を含む所見参照を処置と追補に使い、訂正時は元の応答と照合し直す。古い応答は別に保存する |
| `local` と `cloud` の共通項目 | `workId, targetId, rawRef, verified: true, readOk: true, complete: true, count, findings`。各所見は `severity`（P0〜P3 または major / minor）と `cause`。原文の重大度を維持する |
| `local` の追加項目 | `model: 'gpt-6.2-sol', effort: 'low', fullInput: true, exit: 0`。[確認手順](../README.md#ローカル専用レビューの自動起動)に従い、全変更を対象に取得できたときだけ `fullInput` を true にする。分割取得も可。取得方法・権限を問わず、対象・実効条件・最終応答・禁止操作がないことを確認できない場合や、影響先の調査不能・重要な未確認がある場合は `complete: false`。既に読めた所見は残す |
| `cloud` の追加項目 | 結果が対象にした `head`、`thorough: true`、実行時の有効設定の根拠 `settingRef`。受付だけでは完了にしない |
| `ci` | 必須 CI の対象 `head`、全件成功を示す `passed: true` と根拠 `evidence` |
| `previous` | 同じ仕事の前回の `carryForward`。受容や重複関係が落ちるため `unresolved` だけに絞らない。ゼロ件でも `[]`。前回と同じ参照は一度だけ数え、過去の QA・独立は台帳の元試行とも照合する |

新たに `reviews.local` を判定するときは、レビュー方式を問わず Sol 6.2 Low の実行が必要。旧 High の応答は今回の合格証拠には使えない。旧版で確定した入力と判定は元の強度のまま保存し、履歴の参照には保存結果を使う。当時の判定を再現するときは当時の検証済みコミットを使う。過去の所見は引き続き `previous` に引き継ぐ。

`cause` は親が根拠に沿って付ける原因の識別子または短い説明。同じ原因だけでは所見をまとめない。`rawRef` は前後に空白のない固定の参照とし、同じ原文の内容や順番を変更しない。持ち越しを含む別原文や追補への参照の使い回しを避ける。個別の処置を評価する前に、検査・対象対応・原文・処置一覧に不整合や未完了（`outstanding` を含む）がある場合は、処置を確定せず読み取れた所見を残す。仕事・対象・経路（担当試行または Cloud の報告 HEAD）・原文位置・重大度を特定できる検査結果は、旧版や原因等の転記不足でも保持する。転記不足や矛盾は原文で訂正してから再判定する。帰属不能な入力は親が原文を保全し、復旧まで `outstanding` に残す。同じ HEAD の同一 Cloud 所見が今回も確認できた場合は今回の検証 ID で処置を取り直す。照合は親が渡した記録の間で行う。原文を開く処理、GitHub への問い合わせ、過去記録の探索、台帳への自動保存は行わない。引き継ぎ元を省いて空配列にしたことや、原文と異なる件数の申告までは検出できない。

### 旧形式から切り替えるとき

前回の `carryForward` がない場合は、保存した原文・処置・台帳から[手順4](#使い方)と同じ範囲を復元する。未解決所見と受容した残存不具合は単独でも必ず含め、重複関係があればつながる元所見・重複所見もすべて含める。旧形式の参照をそのまま使わず、次の項目で `previous` の各参照を復元する。

- 共通は `source, workId, targetId, rawRef, number, severity, cause`。元の対象 ID と原文順の番号（1始まり）を使う。
- `source` が `harness-qa` / `harness-reviewer` なら元の `attemptId, location, condition` を加えて台帳と照合する。`local-review` は共通項目のみ、`cloud-review` は当時の報告 `head` を加える。

復元不能や引き継ぎ漏れの疑いは `outstanding` に残し、解消まで保留する。引き継ぎがないと確認できたときだけ `[]` で開始する。

## 処置と追補

- 処置は `finding` に加えて `status, action, requirement, condition, impact, evidence, decidedBy` を必須とする。確認済みの反証・見送り・受容・重複は `non-blocking` と `refute / defer / accept / duplicate` の組み合わせ。受容には `remainingImpact` を残す。処置済みの受容も次の検査で保存した処置と残存影響を照合し、対象変更時は再検証と該当方式の追補を取り直す。修正確認後は持ち越さない。`fix-required` と `pending` は保留する。
- 2経路では各処置に事実の成立 `established` と今回その所見自体に修正が必須だったかを示す `requiresFix` を真偽値で記録する。反証は両方 false、成立した追加保証の見送りや限定的な既存不具合の受容は true / false。重複は元の成立判断に合わせ、別の修正は不要とする。修正確認は必須なら true / true、任意なら true / false とし、どちらにも同じ再検証を求める。契約違反・回帰・重大な実害は修正し、影響不明や重要な未検証は保留する。
- major、P0〜P2 の非ブロッカー判断と、重大度を問わず受容には追補が必要。2経路では major、P0〜P2 の修正確認にも追補を付ける。`confirmation.decision` は確認時の処置全体（`confirmation` を除く）の独立した写し。変更時は再確認する。原文とは別の追補参照を `evidence` に記録し、判定時に写しを作り直さない。
  - 2経路では[必要な独立確認](../AGENTS.md#所見の採否)を仕事記録に残した上で、親が原文、成立条件、契約、反証実験または修正検証と正常対照の操作・結果、残存影響を照合し、処置に `remainingImpact`、追補に `confirmation: { kind: 'parent', decision, targetId, head, localRef, cloudRef, experiment, control, evidence }` を残す。現在の検証 ID・最新 HEAD と両原文の `rawRef` に結ぶ。片方の沈黙を同意とみなさない。
  - 4経路では `confirmation: { decision, attemptId, agent, confirmed: true, evidence }` を添える。判断者と異なる最新の有効な独立担当の試行・担当 ID、確認結果と写しを照合する。
- `duplicateOf` は同じ原因の処置済み原所見を直接指す。重複の連鎖・循環、修正済みの別対象の所見（Cloud 同士では異なる報告 HEAD も含む）で再発を閉じる処置は無効。追補が必要な重複では元の処置の写し `confirmation.originalDecision`（追補を除く）も照合し、元の処置が変われば重複側も再確認する。
- 旧対象の未解決所見と必要な重複元は元の参照を維持する。重複関係とそれぞれの処置も保存し、再検証して渡す。今回の対象で再検証し、処置に `verifiedTargetId` と再検証の根拠を記録する。旧 HEAD の Cloud 所見は、対象 ID が同じでも必ず最新の `verifiedHead` と `verifiedTargetId` の両方で再検証する。どの経路でも、任意で付けた再検証 ID や HEAD も最新のものと照合する。修正を確認した場合は `action: 'fix', status: 'fixed'`。同じ対象の再検査で再掲されなかっただけでは修正済みにできない。Cloud 所見は重複元の修正に依拠する場合も、検証 ID と報告 HEAD が両方変わっていることを必要とする。

## 結果の読み方

方式を記録した台帳では `findingSummary.reviewMode` が仕事の方式を示す。`sourceStatus` は対象外（`not-applicable`）、未実施（`not-run`）、取得・帰属失敗（`unavailable`）、不完全（`incomplete`）、完了（`complete`）を区別する。外部検査が未実施なら項目を省略し、取得できなければ null または `readOk: false` を渡す。`bySource` は対象外の役を含めず、未取得や不完全な経路は `null`、完了した検査は0件を含む実数で示す。方式未記録の旧台帳は再照合でもこの2項目を追加せず、従来の結果を維持する。欠測の内訳は当時の原文で確認する。

2経路では0件でも `findingSummary.sourceRefs` に仕事の ID と開始時刻、検査対象、報告先（`workId, start, targetId, head`）と、当時の原文参照（`local, cloud`）を保存する。開始時刻は0以上の安全な整数（Unix ミリ秒）とする。2経路の作成・新たな予約・観測への投影でこの条件を満たさない入力を拒否する。既存の台帳を読み込んだときに開始時刻が不明・不正なら終了を保留し、元の記録で確認する。仕事 ID、開始時刻、対象 ID の未確定欄は `null`。`sourceRefs.head` は40桁の小文字の16進 SHA が確定した場合のみ保存し、それ以外は `null`。確認に使った `findingSummary.head` の値は維持する。有効な原文参照がない欄も `null`。参照自体は取得に失敗しても残り得る。両方が同じ参照を持つ場合に限り、両方の一覧を読み取って重複と判定できたかを `duplicate` に記録する。親が保留理由に書いた文面から推測しない。これらは親の手元で原本と照合し、外部に転記しない。旧4経路にはこの欄を加えず、既存の2経路の結果にも後から補わない。

複数の task がある経路は、取得・帰属失敗、不完全、未実施、完了の順で優先して示す。担当の試行も応答もない場合は未実施。試行に応答がない場合や、応答を台帳に帰属できない場合は、試行 ID と応答のどちらかで判明した経路に取得・帰属失敗を記録する。経路すら不明なら推測せず全体を保留する。全体検査なしで追加検査だけを実施した場合や、同一応答の二重提出は不完全となる。内訳は原文と `problems` を照合する。

`total` は帰属できた原所見と持ち越しの合計で、重複元と重複先を別々に数える。`items` は元の参照、持ち越し、採否、解決の成否と重複先を保持する。`nonBlocking` の内数が `accepted` と `deferred`。旧対象での所見の修正確認は `fixed` に分ける。

| outcome | 意味 |
| --- | --- |
| `blocked` | 未完了・判断待ち。`problems` を確認する。読み取れた件数が0でも指摘ゼロとは報告しない |
| `zero` | 必須検査がそろい、持ち越しを含めて指摘ゼロ |
| `justified` | 所見があり、全件に有効な処置と根拠がそろって進行可能 |

[回帰試験](../tests/review-evidence.test.mjs)の V76 相当例では、QA・独立・Cloud が各0件でローカル P2 が3件。追補がそろうと `total: 3, nonBlocking: 3, deferred: 2, outcome: 'justified'` となる。

4経路の仕事で `reviews` 自体を省略した旧呼び出しは従来の集計・返却形式を維持する。旧方式の外部検査と過去所見は従来どおり親が照合する。2経路では `reviews` を毎回渡す。台帳に外部レビュー用の担当を追加する必要はない。
