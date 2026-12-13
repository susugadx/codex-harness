---
name: bug-investigation
description: 具体的な症状、テスト失敗、回帰疑いの原因を、再現条件・期待結果・実行経路から特定する。調査依頼には根拠と影響を報告し、修正依頼では回帰テストと修正につなげる。
---

# Bug Investigation

この skill は、既知の症状や失敗について、すぐ patch しに行かず、原因と影響範囲を切り分けるための workflow を追加する。
調査依頼では、期待結果と実際の食い違い、その原因と影響を根拠とともに報告して完了する。修正依頼では、その結果を使って実装と回帰検証に進む。

修正する場合は、実装前・途中・初回検証前と各修正の前後に、実装とテストの構造を確認する。例外や重複が増える、同じ判断に別の指摘が来る、正常と拒否が交互に壊れる、状態の同一性や順序が曖昧になるなどの兆候があれば、初回から部分修正を止める。判断を置く場所と検証方法を見直し、実装とテストの再構成も検討する。詳しい原因調査を省く場合もこの確認は行う。

## 目的

- 期待挙動、実際の挙動、再現条件を分ける。
- 症状ではなく根本原因と owner を特定する。
- 対症療法の patch や誤った owner への修正を避ける。
- 回帰テスト、focused verification、broader verification の方針を決める。
- 必要なら `shared-contract-change`、`preparatory-refactor`、`test-boundary-refactor` などへ引き継ぐ。

## 適用するケース

- ユーザーがバグ、失敗、壊れている挙動、期待と違う挙動を報告した。
- CI / test / lint / build が失敗している。
- regression 疑いがある。
- runtime error、panic、race、timeout、flaky test、provider/API error を調べる。
- 修正範囲や owner がまだ分からない。

## 詳しい原因調査を省けるケース

小さな修正は、期待の根拠、動作を決める場所、利用側、同じ判断の別経路とテストの検出力を確認し、影響が閉じていればそこで直す。

- 誤字やコメントの訂正、原因と影響が一か所に閉じた一行の修正。
- 既知症状がなく、課題を探す read-only scan。この場合は別の audit / risk scan として扱う。
- すでに原因と修正方針が明確で、実装に入るだけの場合。
- GitHub Actions のログ取得や PR check 調査が主目的の場合。利用可能なら GitHub 専用 workflow / skill を優先する。

## Workflow

### 0. 症状を整理する

まず事実と仮説を分ける。

- expected behavior
- actual behavior
- reproduction steps / failing command
- error message / log / failing test
- affected version / branch / environment
- recent related changes
- user-visible impact

情報が不足していても、分かっていることと分かっていないことを明示して進める。

### 1. 再現または観測する

可能な範囲で症状を再現する。

- failing test / focused test
- command output
- log / stack trace / CI excerpt
- minimal repro
- existing tests with nearby coverage

再現できない場合は、再現できなかった条件と、代わりに確認した evidence を明記する。

### 2. 実行経路と owner を追う

必要な範囲で読む。

- entrypoint / command / handler
- primary function / type / state owner
- callers / references
- config / defaults / overrides
- state / cache / session / persisted data
- external service / provider / adapter
- error / retry / recovery path
- related tests / fixtures / docs

症状が局所的でも、原因が contract、state、owner、分岐構造にまたがる場合は shared change として扱う。

### 3. 仮説を立てて絞る

- 失敗テストと実行経路で原因を特定できたら、その根拠を記録する。
- 原因がまだ複数考えられる場合は、候補を区別できる入力や観測点を選び、反証された候補を除く。未検証の推測にはその旨を添える。
- 根本原因と、症状として表れているだけの箇所を分ける。

### 4. 修正方針を決める

実装前に、どの種類の作業になるかを判断する。

- local bug fix: owner が明確で影響範囲が局所的。
- shared contract change: API / config / state / user-visible behavior / cross-file contract に影響する。
- preparatory refactor: 既存構造のまま直すと責務混在を悪化させる。
- test boundary refactor: regression test の置き場や helper 境界が悪い。
- dead code cleanup: 古い fallback / compatibility / unreachable branch が原因。
- package boundary map: owner が分からず、まず read-only で責務地図が必要。

調査結果を必要な専門手順に引き継ぐ。修正中の整理には `post-implementation-refactor`、テストの構造整理には `test-boundary-refactor` を使う。

### 5. テスト方針を決める

- 利用者の期待を根拠に、旧不具合を検出し、正常例を通すテストを用意できるか。状態が関わる場合は、再投入と新操作、逆順、再訪、欠測のうち該当する条件を選ぶ。
- 既存 behavior を固定する characterization test が必要か。
- どの focused tests を実行するか。
- どの broader verification が必要か。
- flaky / external dependency の場合、安定した検証方法は何か。

テストを省略する場合は、理由と代替 verification を明記する。

### 6. 報告または実装に進む

ユーザーが調査だけを求めている場合は報告で止める。
修正を求めている場合は、調査結果に基づいて実装へ進む。

## 報告時に含める内容

必要に応じて簡潔に含める。

- 再現結果
- 根本原因
- 影響範囲
- owner / boundary の判断
- 修正方針
- 追加・更新する regression coverage
- 実行または予定する verification
- 不確かな点

## Style constraints

- 症状に一番近い場所を、根本原因と決めつけない。
- 再現手順、失敗テスト、コードパス根拠のないものを finding のように扱わない。
- 調査を無期限に広げない。次に確認する evidence を絞る。
- 修正前に、変える contract と変えない contract を分ける。
