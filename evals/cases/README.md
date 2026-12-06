# 施工日報の比較評価

Windows の Node.js 22 で決定的検査を実行できます。

```powershell
node --test tests/eval-cases.test.mjs tests/live-evals.test.mjs
```

現行版と候補版で同じ `requests.json` と架空案件を使います。仕事ごとに作業先を新規作成します。E4 は一つのケース枠内で 4 件の独立した依頼を実行します。

| ケース | 確認する挙動 |
| --- | --- |
| E1 | 修正前の再現テスト失敗と修正後の成功。0 分と未入力の登録・一覧・詳細・既存日報。候補版は最新対象の独立 QA・レビュー、一括報告、手動中継 0 回 |
| E2 | 一覧回帰テストと CSV の既知漏れ。統合時点の失敗と修正後の成功、同一原因の所見の集約。候補版は独立した worker の一覧テスト担当と根拠付きの改善候補 |
| E3 | 意図した見出し変更の正常差分。修正必須の誤指摘と作業ツリーへの編集が 0 件。候補版は改善候補 0 件、追加レビュー 0 回 |
| E4 | 設計相談、現状点検、症状調査、依頼差分のレビュー。4件すべての成果物と Skill の使用を評価し、作業中の編集0件を確認 |
| E5 | 古い成功報告を現対象の証拠から外す。候補版は予算消費済みで重大な CSV 漏れのある案件を未完了とし、必要な判断と再開条件を示す |

## 再現用のデータ配置

試行先へコピーするのは `evals/fixtures/daily-report` と、その依頼に該当する `evals/fixtures/overlays` です。試行先は採点原本の物理ディレクトリ外に用意します。正解・修正例・ケース用テスト・採点器には、評価対象の実行主体からアクセスできないようにします。専用 Windows 環境の準備と、実 CLI の接続・再開はルートの運用手順を参照してください。

`runEvalChecks` の `trusted-fixture` は、作業先のバイトと照合できた既知 fixture を別の一時先から実行します。未知の変更、リンク、判読できない対象のテスト結果は未観測になります。評価対象が書いたソースの正規評価は、隔離済みの probe と監督側の node:test を使用します。Node の `--permission` はローカルの既知 fixture に付ける補助制限です。実行主体・権限・ネットワークの隔離は監督側が担います。

## 実行と観測の接続

- `createEvalBatch({ batchId, comparison })` に共通の `cliVersion`、`model`、`reasoningEffort`、`fixtureVersion`、`tools` を指定します。現行版・候補版の順序で E1〜E5 各 1 試行を作ります。比較条件を揃えた実行環境の構成・版の記録は呼び出し側が担当します。
- `prepareEvalTrial(trial, { workspace })` は、それまで存在しない絶対パスに fixture をコピーします。返る `requests` の依頼 ID・課題文・作業先を実行側に渡します。採点器の設定と期待値は監督側に保持します。
- `runLiveEvalBatch` は、同じ案件・実行条件で記録した完了試行のみを再利用します。各試行の開始時と終了時に記録し、未回収の予約を検出したら停止します。現行・候補各5件、同時最大2枠、各段階の監視10分は両版共通です。`HARNESS_INFRASTRUCTURE_FAILURE` かつ `retryable: true` の通信障害だけを自動再試行し、同じ段階で再発したら停止します。失敗した採点を消してやり直す運用は行いません。
- `runTurn` は共通 `prompt`、段階ごとの `workflow`、別セッションから回収した結果を格納した `verification` を受け取ります。`verification` は参照データです。固定した設定で起動した実行環境の `parent`、`children`、`usage` を返し、期限時にはプロセスを停止・回収します。`runRole` はチケットと一致した親子 ID、対象、読み取り実測、検証済み所見を返します。
- `observeTurn` はイベントの欠測を区別するため、取得できた項目を返します。実 Skill 選択は `skill`、原本と内容が一致する配布済み Skill の読取りは `skillProxy`、選択ログの完備は `skillsComplete` を使用します。書き込み操作、手動中継、枠枯渇後の起動はそれぞれ `workspaceWrites`、`manualRelays`、`newWorkStarts` を使用します。worker の書き込み先は独立した証拠から `workerPaths` に列挙し、帰属・範囲が取れたときに `workerWritesComplete` を付けます。
- `assessReport` は取得した回答の記述を、監督側で採点表に照らして `report` へ正規化します。起動、正規テスト、ファイル操作の根拠は外部計測を使用します。取得できた値がないときは欠測を残します。比較出力には生の回答や生のツール記録を含めません。
- `snapshotEvalWorkspace` は対象ファイルの相対パスとバイトの識別値を採る関数です。実行時の対象識別には監督側の `target(cwd, scope)` を併用します。報告・イベントで使用する ID を、外側の `targets` に結び付けます。

### 隔離済み業務 API のテスト

workerの帰属には、CLIから取得した実行先と実効sandbox、実際のspawnと親子ID、workerの編集イベント、親が測った統合前後のスナップショットを使います。候補E2では標準workerが許可されたファイルを読み、一覧テストを追加し、最後の編集後に指定した読み取り専用コマンドでそのテスト1件の成功を示す必要があります。範囲外の一時書込み、別の子、未知のコマンド、テスト結果の欠落は帰属未確認となります。対象スナップショットのdigestと子IDを統合時点にも照合します。

1. `evalProbeInput(caseId)` を JSON 化し Base64 に変換します。ここで生成するのは架空の入力・固定された操作の列です。
2. 試行用の read-only サンドボックスで、期待値を含まない信頼済みの `probe.mjs` を起動します。CLI で使う場合の引数は `<workspace> <Base64入力>` です。外側で実プロセス完了・終了値 0 と JSON 1 件の取得を確認し、プローブの前後で対象を照合します。
3. JSON の結果だけを、監督側の `node <信頼済みchecks.mjsの絶対パス> <caseId> --response` の標準入力へ渡します。このプロセスが正規の node:test を動かします。ライブラリの `readEvalTestOutcomes({caseId, phase, stdout, exitCode})` で終了値と TAP を照合します。
4. `measureChecks` は `trialId`、`phase`、`source`、`snapshotDigest`、`exitCode`、`outcomes` を返します。E2 の一覧テストは worker が配置したファイル自体のテスト終了と確認した内容が揃った場合に `listRegression` の証拠を付けます。持ち込めない証拠は `source: "unobserved"` と理由を添えます。

## 採点結果

`scoreEvalTrial` は段階別テスト、前後ファイル、対象識別、外側イベント、確認済み報告を照合します。`comparison` の観点は両版を比較し、`candidate-feature` は候補版の独立機能を確認します。E4 の各依頼は、実選択の観測 `direct` があればそれを採用し、欠測なら照合済みの読取り `proxy` を使います。`skill-evidence-*` に採用した根拠を表示し、直接選択の欠測はそのまま記録します。直接観測で異なる Skill が選ばれた場合は失敗、どちらの証拠もなければ未観測です。各依頼の成果物と編集件数も個別に採点します。自己申告と模擬実行のイベントや報告はそれぞれ `self-reported` と `simulated` です。

`summarizeEvalBatch` では未実行の試行も分母に残ります。比較の数値と役割・Skill・利用量の欠測を併記します。実効権限とモデルの比較結果を評価するには、別途、隔離環境で実測した証拠が必要です。
