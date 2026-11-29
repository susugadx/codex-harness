---
name: bug-investigation
description: 具体的な症状、テスト失敗、回帰疑いの原因を、再現条件・期待結果・実行経路から特定する。調査依頼には根拠と影響を報告し、修正依頼では回帰テストと修正につなげる。
---

# Bug Investigation

この skill は、既知の症状や失敗について、すぐ patch しに行かず、原因と影響範囲を切り分けるための workflow を追加する。
調査依頼では、期待結果と実際の食い違い、その原因と影響を根拠とともに報告して完了する。修正依頼では、その結果を使って実装と回帰検証に進む。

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

## 適用しないケース

- typo、comment-only、明白な one-line local fix。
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

必要な skill があれば、実装修正へ進む前にその workflow に引き継ぐ。

### 5. テスト方針を決める

- 失敗を再現する regression test を追加できるか。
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
