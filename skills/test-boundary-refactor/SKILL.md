---
name: test-boundary-refactor
description: テストの配置や fixture・fake・assertion の責務を整理するときに使う。異なる契約が同じテストに混ざる、準備処理が条件を隠す、期待値が本体の実装を写して回帰を見逃す、といった問題を扱う。
---

# Test Boundary Refactor

この skill は、テストコードの肥大化や helper の責務混在を避けるための workflow を追加する。
production code の契約変更や cross-file contract に影響する場合は、必要に応じて `shared-contract-change` も併用する。この skill は test structure / test helper boundary を主対象にする。
ユーザーや計画が実装後の包括的な構造確認（Final-B）を指定している場合は、その範囲のテストと関連 helper を確認する。調査・レビューの依頼は所見を報告して完了する。整理を含む依頼では、確認した問題を解消する変更を行い、関係するテストを再実行する。

## 目的

- 巨大な test file に無関係な検証を追加し続けない。
- setup、fixture construction、assertion policy、behavior tests の責務を分ける。
- production code の実装詳細や source of truth をテスト側に複製しない。
- 本命のテスト追加前に、必要な範囲で test owner を整理する。
- Final-B では、新規/更新テストが「本当に contract を固定しているか」「helper や table に実装都合を隠していないか」を徹底的に見る。
- regression / counterexample / characterization / status snapshot / fixture / fake を、責務 owner ごとに読みやすく保つ。
- 同じ契約のケースを追加でき、前提と期待結果が明確なら、既存のテストにそのまま追加できる。

## 適用するケース

- 既存 test file が大きく、今回のテストを足すと責務がさらに混ざる。
- 1 つの test file に複数の contract / behavior / command / provider / state path の検証が混在している。
- test helper が setup、fixture 生成、assertion、policy 判断をまとめて抱えている。
- テストが production 実装の分岐や計算を写経していて、同じバグを見逃す可能性がある。
- regression test を追加したいが、適切な test owner や置き場所が曖昧。
- ユーザーや計画が既存テストの移動・分割・構造確認を求めている。
- focused tests は通るが、肝心の counterexample / edge case / contract boundary が helper や table に埋もれている疑いがある。
- JSDOM setup、browser/API fake、daemon/server fake、transport fake、fixtures、assertion helper、test cases が同じ file に混在している。
- success / failure / data-loss / security / config / provider-facing caller path など、意味の違う contract が同じ test file / table に混在している。
- provider-facing behavior を pure helper test だけで固定していて、caller 経由 test がない。

## 適用しないケース

- 同じ契約のケースを追加するだけで、既存の setup と assertion で期待する挙動を直接検証できる。
- snapshot / golden / fixture の機械的更新のみ。
- comment-only、typo、test name の軽微な修正のみ。
- production contract の影響確認が主目的の場合。この場合は `shared-contract-change` を優先する。
- 不具合修正が主目的の場合は、症状と原因に応じて調査・修正を進める。回帰テストの設計上の問題が分かったときに、この手順を使う。

## Workflow

### 0. 分類する

- この変更が test boundary refactor かどうかを短く述べる。
- 該当しない場合は、この skill の workflow を止めて通常の作業に戻る。
- production contract も変わる場合は、test boundary と production contract を分けて扱う。
- Final-B comprehensive mode か通常の test boundary refactor かを明示する。
- Final-B comprehensive mode では、test diff / fixture / fake / helper / table test を広めに対象化する。差分に直接出た test file だけで止めない。

### 0.5 Test diff inventory

Final-B comprehensive mode では最初に test diff inventory を作る。

- 新規/変更/削除された test file。
- 新規/変更された setup helper、fixture builder、fake、mock、assertion helper、golden/snapshot。
- 追加/変更された table test と、その table が扱う contract。
- production diff に対応する regression / counterexample / caller 経由 test の有無。
- test helper の callers と sibling test files。
- 巨大 test file、複数 owner を含む test file、helper が肥大化した file。

`rg` で helper 名、fixture 名、fake 型、assertion helper、test case 名の callers を確認する。

### 0.6 調査結果から整理の要否を決める

今回の変更でどのテストの前提や期待値が読み取れなくなったか、どの回帰を検出できなくなったかを確認する。問題が見つからず、指定された確認が済んだ場合はそこで完了する。

- 複数のテストが同じ fake の初期化を別々に実装し、既定値の違いで結果が変わる場合は、その初期化を共有する。
- テスト整理中に本体の問題を発見したら、期待結果と観測結果、その問題が存在した時点を報告する。テスト整理だけの依頼では本体を編集しない。

### 1. 編集前に test owner を決める

編集前に必要な範囲で次を確認する。

- 追加または更新する test が固定する contract / behavior
- 意図的に変えない behavior
- 既存 test file の owner
- 関連する setup / fixture / assertion helper
- production 側の source of truth
- focused verification と broader verification の範囲
- counterexample / regression test の owner
- caller 経由 test と pure unit test の分担
- table test に入れるべき boundary と、別 test に分けるべき boundary

owner が曖昧な場合は、本命テスト追加の前に小さな test boundary refactor を行う。
Final-B comprehensive mode では、owner が曖昧なまま「既存 test file に近いから足す」を禁止する。

### 2. 配置を決める

- test file は、実装都合ではなく contract / behavior / public entrypoint / state path の owner に合わせる。
- 複数 behavior を 1 file に集める場合は、同じ owner の境界に閉じていることを確認する。
- 既存の巨大 test file に追加する前に、新しい focused test file へ分けるほうが読みやすいか判断する。
- helper 専用 file を作る場合は、どの test owner のための helper か分かる名前にする。
- regression / counterexample は、失敗した contract の owner に置く。reviewer finding の症状箇所ではなく、policy owner / public entrypoint / caller path のどれを固定するか決める。
- 1 つの table に success/failure/data-loss/security/config/status など意味の違う contract を混ぜない。混ぜる場合は同じ owner の同じ classifier / strategy contract に閉じる。
- provider-facing projection / prompt / status / report のような caller-visible behavior は、pure helper test だけでなく caller 経由 test を置けるか確認する。

### 2.5 分割する条件

テストが固定する挙動と、失敗時に原因を特定できるかで配置を決める。

- 一つの table に別々の契約のケースを足すために共通の期待値計算が複雑になったら、契約ごとにテストを分ける。
- fixture が前提を隠している場合は、まずそのケースで重要な入力を明示する。複数のケースに影響する準備処理は、それを使うテストに合わせて整理する。
- 呼び出し元でだけ起きる回帰は、実際の呼び出し経路を通るテストで固定する。

### 3. Helper の責務を分ける

- setup helper は環境や依存を作る責務に閉じる。
- fixture helper は入力データや状態を作る責務に閉じる。
- assertion helper は期待結果の表明に閉じる。
- policy 判断、期待値計算、production と同じ分岐の再実装を helper に隠さない。
- helper が複数の責務を持つ場合は、呼び出し側の可読性を保てる範囲で分ける。
- helper が expected value を生成する場合、production source of truth の写経になっていないか確認する。
- fake / mock は concrete implementation policy を知らないようにする。fake が policy 判断を持つなら、production owner の contract とズレる risk を書く。
- assertion helper は「何が壊れたか」を失敗メッセージで示す。巨大な equality だけで contract 名が分からない assertion は避ける。
- fixture builder は、default が test contract を隠さないようにする。重要 field は test case 内で明示する。

### 3.5 Final-B test quality gates

Final-B comprehensive mode では次を必ず確認する。

#### Contract Mapping Gate

各新規/更新テストについて:

```text
test:
contract fixed:
not fixed:
production owner:
caller path:
counterexample / regression:
```

- `contract fixed` が書けない test は、名前・配置・assertion を見直す。
- production implementation detail だけを固定している test は、public contract または owner contract へ寄せる。

#### Counterexample Coverage Gate

- impact recovery / reviewer finding / self-audit で見つけた counterexample が test として残っているか確認する。
- counterexample が helper の default に埋もれて読めない場合は、test case 内で明示する。
- success と failure、keep と compact、apply と dry-run、raw と provider-facing など対になる境界は、必要なら sibling case を置く。

#### Helper Responsibility Gate

- setup / fixture / assertion / policy expectation が 1 helper に混ざっていないか確認する。
- helper 名が責務を表していない場合は rename または分割する。
- production policy を test helper に写経していたら `MUST` refactor。

#### Table Test Boundary Gate

- table が同じ contract boundary だけを扱っているか確認する。
- case 数が多く、失敗時にどの contract が壊れたか分からない場合は table を分割する。
- unrelated edge cases を同じ table に足している場合は focused test file / test function へ分ける。

### 4. テストを追加・更新する

- 整理前に検出できた失敗を、整理後も同じ契約に対して検出できることを確認する。
- 意図的に変えない behavior も、回帰リスクがある場合は固定する。
- regression test は、失敗条件や再現 path が分かる名前にする。
- table test は網羅性より境界の読みやすさを優先し、無関係なケースを同じ table に混ぜない。
- counterexample test は、入力、期待 contract、なぜそれが regression なのかが test 名または assertion から分かるようにする。
- helper 抽象化で test 本体から重要条件を消しすぎない。重要な contract field は test body に残す。
- 本体修正も依頼され、直前の実装差分が不具合を生んだと確かめられた場合に `post-implementation-impact-recovery` を使う。発生時点が不明なら、その旨と確認できた経路を報告する。

### 5. 実装後セルフレビュー

完了報告の前に、実際の diff を見て確認する。

- test refactor が production behavior を変えていないか。
- 新しいテストが巨大 test file の責務混在を悪化させていないか。
- helper が setup / fixture / assertion / policy を混ぜていないか。
- production code の実装詳細や source of truth をテスト側に複製していないか。
- 古い contract を前提にした helper、fixture、互換テストが残っていないか。
- 分割した場合、移動漏れや重複した検証がないか。
- 新しいテストが production logic の写経ではなく、独立した期待 contract を表明しているか。
- regression / counterexample が helper default に隠れていないか。
- 整理を行った箇所で、元のテストが検出できた失敗を引き続き検出できるか。

### 6. 検証する

- まず該当 package / focused test を実行する。
- shared helper や広い test file 分割に触れた場合は、影響する package の broader test も実行する。
- caller 経由 test を移動/追加した場合は、pure unit test だけでなく caller package test も実行する。
- Final-B comprehensive mode では、test boundary refactor 後に `git diff --check` を実行する。
- 検証を省略した場合は理由を明記する。

## 報告時に含める内容

必要に応じて簡潔に含める。

- test boundary refactor と判断した理由
- Final-B comprehensive mode か通常 mode か
- test diff inventory の要約
- 明確にした test owner / helper boundary
- 指定された構造確認で見つかった問題と、その根拠
- 追加・更新した regression coverage
- 実施した整理と、その整理で検証しやすくなった挙動
- 実行した verification
- 残る test debt がある場合は file / function / helper 単位で具体的に示す

## Style constraints

- テスト整理を名目に、今回の behavior と無関係な大規模移動を混ぜない。
- テストが読みにくくなる helper 抽象化は避ける。
- 失敗時に何が壊れたか分かる assertion を優先する。
- 未解決の問題を報告する場合は、その箇所とテストへの影響を示す。
