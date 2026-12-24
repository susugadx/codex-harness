---
name: test-coverage-improvement
description: 回帰テストの追加、エラーや状態遷移の検証、カバレッジ改善に使う。仕様と利用者の操作から、まだ検出できない誤りを絞り、再現例と正常対照で検出力を確かめる。準備や検証の責務を整理するときは test-boundary-refactor を併用する。
---

# Test Coverage Improvement

この skill は、テスト追加やカバレッジ向上を「数字合わせ」ではなく、未固定の contract / failure mode をテストで固定する作業にするための workflow。

## 目的

- coverage gap を behavior / contract / edge case / error path として説明できるテストに変える。
- 行を踏むだけの低価値テスト、production 実装詳細の写経、意味の薄い snapshot を避ける。
- 追加したテストが、次の実装やレビューで実際に regression を止める状態にする。
- coverage の before / after と、増えなかった場合の理由を明示する。

## 適用するケース

- ユーザーが「テスト追加」「カバレッジ上げて」「未テストを埋めて」「回帰テストを足して」と依頼した。
- bug fix / behavior change に対して regression test を追加する。
- coverage report から未カバー branch、error path、state transition、boundary value を埋める。
- 既存テストが happy path に寄っていて、negative case や edge case が不足している。

## 適用しないケース

- 既存 test file / helper の責務整理が主目的。この場合は `test-boundary-refactor` を優先する。
- 既知バグの原因調査が主目的。この場合は `bug-investigation` を使う。
- production contract の変更確認が主目的。この場合は `shared-contract-change` を使う。
- 既知バグなしの課題探索が主目的。この場合は `repo-risk-audit` を使う。

## Workflow

### 0. 検出したい誤りを決める

仕様・依頼・利用側から期待結果を決め、変更する挙動と保つ挙動を分ける。実装前・途中・初回検証前と各修正の前後に実装とテストの構造を確認し、現在通っている試験のどれが、何を壊せば失敗するかを調べる。例外や重複が増える、同じ判断に別の指摘が来る、正常と拒否が交互に壊れる、状態の同一性や順序が曖昧になるなどの兆候があれば、最初の指摘からテストの追加と部分修正を止めて設計に戻る。

- 対象 package / feature / file / behavior を明示する。
- 数字目標だけでなく、固定したい contract / failure mode を言語化する。
- scope が広すぎる場合は、coverage gap が大きい領域や最近変更した領域から focused に始める。
- 既存 test file が肥大化している、helper が混ざっている、置き場所が曖昧な場合は `test-boundary-refactor` を併用する。

### 1. Baseline を取る

repo の標準コマンドを優先して、現在の coverage と失敗状態を確認する。

- focused test / package test
- coverage report / coverage profile / HTML report / uncovered lines
- 既存 failing tests
- 関連 docs / generated / fixtures / snapshots

coverage command が分からない場合は、repo の Makefile、package scripts、CI config、README を確認する。

baseline を取れない場合は、理由を明記して focused test から始める。

### 2. Coverage candidate を選ぶ

未カバー箇所をそのまま全部埋めない。次の優先順位で候補を選ぶ。

- user-visible behavior / public API / CLI / config / persistence / external I/O の contract
- validation、fallback、unknown、old data/config、partial failure、retry/recovery
- state transition、cache/session lifecycle、write/read/migration の非対称
- boundary value、empty / nil / zero value、large input、timeout
- 変更した判断を共有する別の入口や、直近の指摘で影響が疑われる経路

状態の同一性や順序が結果に影響する場合は、同じ入力の再投入と新しい操作、逆順、再訪、欠測と復旧のうち何を区別するかを決める。例えば再送で重複を防ぐ機能なら、再送で件数が増えないことと、内容が同じでも別の依頼なら件数が増えることを対で試す。

private helper の trivial line、getter/setter、到達不能に近い defensive branch は、価値を説明できない限り優先しない。

### 3. Test value gate

各テストについて、編集前に次を満たすか確認する。

- 何の behavior / contract を固定するか説明できる。
- 失敗した時に何が壊れたか分かる assertion がある。
- production 実装と同じ分岐や計算をテスト側に写経していない。
- 既存テストと同じことを名前だけ変えて繰り返していない。
- flaky な clock / random / network / filesystem state に依存しない。必要なら fake / temp dir / deterministic fixture を使う。
- coverage 数字のためだけに public surface を広げていない。

この条件を満たさないテストは追加せず、期待値の根拠や検査の入口を見直す。必要な保証が確認できない場合は、残る問題と理由を記録して完了を保留する。

### 4. Test level を選ぶ

coverage gap に対して、最も小さく安定して contract を固定できる test level を選ぶ。

- unit: pure logic、branch、validation、small failure mode、boundary value を固定する。
- integration: config、filesystem、adapter、persistence、migration、generated/docs boundary など複数 component の接続を固定する。
- E2E: CLI / UI / user workflow、複数 subsystem がつながる critical path、manual/auto path の代表ケースを固定する。

E2E は coverage percentage を上げるための主力にしない。追加する場合は、flake risk、runtime cost、setup/cleanup、CI impact、失敗時の診断容易性を確認する。

少数の具体例で契約を固定できるなら、既存のテストやテーブルテストで十分。具体例で漏れやすい条件に応じて、次の方法を選ぶ。

- 入力の組み合わせが多い場合は、プロパティベーステストで入力を生成し、契約から決めた性質を確かめる。
- 順序や履歴で結果が変わる場合は、操作列テストで再送と新規操作、逆順や復旧などを試し、結果と必要な状態を確かめる。

生成した入力や操作列で失敗したら、秘密を含まない架空データで再現できる入力や操作列を残す。再実行に必要なら seed も残す。

#### 利用者の入口から結果を確かめる

内部関数の試験が通っても見逃す例を考え、変更が届く経路だけを選ぶ。隔離した環境で架空のデータを使い、通常の操作と、途中で失敗してから復旧する操作を比べる。

- Web では一覧から編集して保存し、画面を開き直して値を読む。対応する狭い画面でも保存ボタンに届き、失敗の表示を読んで再操作できるか試す。Orca で画面操作が必要なら、許可された範囲で既存の画面操作手順を使う。
- CLI では配布するコマンドに保存先を指定し、終了値・標準出力・標準エラーを確認する。書き込み失敗の原因を除いて再実行し、別プロセスで同じ保存先から読み戻す。
- API では公開経路から更新し、応答と後続の取得結果を保存先の確定値と照合する。更新後に応答だけが途切れる例では、仕様に沿って再照会や再送を行い、件数と内容を確認する。

### 5. Test owner と配置を決める

- test file は implementation file ではなく、behavior / contract / entrypoint / state path の owner に合わせる。
- 巨大 test file に無関係なケースを足さない。
- setup helper、fixture helper、assertion helper の責務を混ぜない。
- table test は同じ contract の境界値に閉じる。無関係な behavior を 1 つの table に混ぜない。

配置や helper 境界が主な問題なら `test-boundary-refactor` に切り替える。

### 6. テストを追加する

- 可能なら public entrypoint または contract owner に近い API から検証する。
- error path / negative case では、単に error が出るだけでなく、state が壊れていないことも必要に応じて検証する。
- 拒否条件を試すときは、正常対照から着目する条件だけを変え、期待する拒否理由を確かめる。複数の条件が必要な拒否なら、成立に必要な差だけを残す。例えば期限前に受理し、期限ちょうどから拒否する予約では、同じ初期状態から必須 ID を含む同じ入力を別々に試す。時刻だけを変え、期限前は予約が成立し、期限ちょうどは期限切れで拒否され、予約が作られないことを確かめる。
- regression test は、症状または壊れ方が分かる名前にする。
- production code をテストのためだけに広げない。testability のための refactor が必要なら `preparatory-refactor` として扱う。

### 7. 再測定する

回帰の検出には `test-boundary-refactor` の「反例と正常対照を同じ条件で試す」を使う。同じ再現例で旧不具合を検出し、修正後の期待結果と、維持する正常例の成功を確かめる。準備の失敗や偶然のタイムアウトは不具合の検出に含めない。重複する試験は、整理後も元の失敗を検出できることを確認してから削除する。

比較できる旧版がなく、重要な誤りに対する検出力を確かめたい場合は、隔離したミューテーションテストを使える。隔離コピーと架空データを使い、例えば期限の判定だけを外す。元の実装では両例が期待どおりで、コピーでは反例が対象の誤りを検出し、正常対照が通ることを確かめる。仮の変更は成果に含めない。

- 追加した focused tests を実行する。
- 対象 scope の coverage を再測定する。
- shared helper や広い test boundary に触れた場合は broader tests も実行する。
- coverage が上がらない場合でも、重要 contract を固定したならその価値を説明する。数字だけ上がったが価値が薄い場合は見直す。

### 8. セルフレビューする

- coverage のためだけの浅い assertion になっていないか。
- production 実装詳細や source of truth をテスト側に複製していないか。
- fixture / helper が古い contract を固定していないか。
- untracked test file、snapshot、generated fixture が漏れていないか。
- coverage report と実際の behavior 固定が対応しているか。
- E2E を追加した場合、より小さい unit / integration test で固定できるものを E2E に押し込んでいないか。

## Output format

既存の仕事記録に該当する結果を短く残す。件数・行数や網羅率の増減だけで成否を決めない。

```text
Test coverage improvement:
- scope:
- baseline:
- coverage gaps selected:
- test level selected:
- tests added/updated/removed:
- regression observed / normal control:
- test owner/helper boundary:
- coverage after:
- verification:
- gaps intentionally left:
```

## Style constraints

- coverage percentage だけを目的にしない。
- coverage percentage 目的だけで E2E を増やさない。
- private implementation の行を踏むためだけのテストを増やさない。
- production logic をテスト helper に写経しない。
- 巨大 test file や曖昧 helper をさらに肥大化させない。
- テスト追加で見つけた production bug は隠さず、必要な workflow に切り替える。
