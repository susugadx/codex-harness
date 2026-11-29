---
name: package-boundary-map
description: 実装前にパッケージやモジュールの責務、依存方向、公開 API、分割候補を読み取り専用で調べる。分割案の比較や、新しいコードの置き場所を決めるときに使う。
---

# Package Boundary Map

この skill は、コードベースの folder / package / module 境界を read-only で整理し、実装やリファクタリング前の判断材料を作るための workflow を追加する。
目的は、理想構成を一気に押し付けることではなく、現在の構造で owner が見える場所、曖昧な場所、次に分けるべき候補を evidence-based に示すこと。

## 目的

- folder / package / module ごとの owner を言語化する。
- 依存方向、public surface、test boundary を把握する。
- 新しいコードをどこに置くべきか判断しやすくする。
- package split や file 移動の前に、現状の責務地図を作る。
- 「見た目の整理」と「変更範囲を小さくする設計上の整理」を区別する。

## 適用するケース

- 既存 folder / package が大きく、複数 owner を抱えていそう。
- 新しい実装をどこに置くべきか迷う。
- package split、folder 移動、file 移動の前に現状整理したい。
- `utils` / `helpers` / `common` に domain logic が集まっている疑いがある。
- tests / fixtures / helpers の置き場も production boundary とズレていそう。
- 実装前に、影響範囲や依存方向を把握したい。

## 適用しないケース

- focused な単一 file 修正で、owner が明確。
- typo、comment-only、純粋な rename。
- 合意した Go パッケージ分割の実施依頼は `package-boundary-refactor` が担当する。機能変更前に重複する判断を整理する依頼は `preparatory-refactor` が担当する。
- shared contract、config、state、API、user-visible behavior の変更確認が主目的の場合。この場合は `shared-contract-change` を使う。

## Workflow

### 0. 調査範囲を決める

- 対象 repo / subtree / package を明示する。
- read-only の owner map 作成なのか、後続の refactor 実装も含むのかを分ける。
- 後続で実装する場合でも、この skill ではまず現状整理を先に行う。

### 1. 構造を把握する

必要な範囲で確認する。

- folder / package / module tree
- build unit / package list
- entrypoints / commands / public APIs
- file 数、test file 数、大きい file
- import / dependency direction
- production files と tests / fixtures / helpers の対応
- docs / generated code / scripts からの参照

すべてを無差別に読む必要はない。対象範囲の owner 判断に必要な evidence を優先する。

### 2. Owner map を作る

対象ごとに短く整理する。

- current owner: その folder / package が今担っている責務
- contained responsibilities: 実際に含まれている責務
- public surface: 外へ見せている型・関数・コマンド・設定
- dependencies: 依存している層と依存されている層
- test boundary: tests / fixtures / helpers の置き場と責務
- mismatch: owner と実態がズレている箇所

### 3. 境界の匂いを確認する

- 1 package に orchestration、pure logic、I/O、state update、formatting が混在している。
- 同じ policy 判断や source of truth が複数 package に散っている。
- call site が低レベル詳細や provider / adapter 差分を知りすぎている。
- public surface が広すぎる、または import cycle 回避のための薄い wrapper がある。
- tests が production boundary と対応しておらず、巨大 test file や曖昧 helper に寄っている。
- folder 名が責務ではなく技術分類や曖昧な bucket になっている。

### 3a. 設計の穴 / 責務不明のパターンを分類する

境界問題は「大きい file」だけで判断しない。次のどのパターンかを分ける。

- ownerless decision: default / override / fallback / validation / threshold の owner がなく、複数 call site が同じ判断を持っている。
- wrong dependency direction: domain 層が CLI/UI/transport/provider の詳細を import している、または低レベル package が高レベル flow を知っている。
- public surface leak: 本来 package 内部で閉じる型・helper・option が export され、外側に policy 判断が漏れている。
- utility bucket: `utils` / `helpers` / `common` が domain policy、runtime 判断、config 解釈、error recovery を抱えている。
- path asymmetry: write/read、runtime/warning、manual/auto、sync/async、success/error の path が別 package で別々の source of truth を持っている。
- state owner drift: persisted state、remote state、cache、session、in-memory state の lifecycle owner が package 境界と一致していない。
- primitive policy leak: `bool`、`string`、map、options struct が広がり、呼び出し側が暗黙の contract を知る必要がある。
- test boundary drift: production owner と test owner が対応せず、fixture / assertion helper / snapshot が実質的な contract になっている。
- import-cycle workaround: import cycle 回避のためだけに薄い adapter / interface / wrapper が追加され、根本の依存方向が整理されていない。
- premature split: package split によって export が増えすぎ、file split よりも contract が広くなっている。

### 4. 候補を出す

実装は急がず、候補として整理する。

- keep: 現状維持でよい境界
- rename: 名前を直せば owner が伝わる境界
- file split: 同じ package 内の file 分割で十分な境界
- package split: 独立 owner と小さい API を持てる境界
- move: domain logic を正しい owner に戻す候補
- delete: 不要な wrapper、compatibility layer、dead code の候補

package split を提案する場合は、なぜ file split では不十分か、どの API を export する必要があるか、import cycle のリスクがあるかを明示する。

### 5. 報告する

報告は、実装計画ではなく owner map と判断材料を中心にする。

- 対象範囲
- 現在の package / folder owner map
- 曖昧な boundary と evidence
- 次に触るなら優先すべき boundary
- すぐ分けないほうがよい boundary と理由
- Go の分割を実施する依頼があれば、根拠となる責務・依存関係を `package-boundary-refactor` に渡す。調査だけの依頼は、分割案の報告で完了する。

## Output format

必要に応じてこの形を使う。

```text
Scope:

Owner map:
- path:
  owner:
  contains:
  public surface:
  dependencies:
  tests:
  boundary notes:

Recommended next boundaries:
- target:
  reason:
  suggested action:
  risk:

Do not split yet:
- target:
  reason:
```

## Style constraints

- 推測だけで boundary 問題を断定しない。file / package / import / test / call site の根拠を添える。
- 理想構成の大改造を提案するより、次の変更で効く小さい boundary から示す。
- `utils` / `helpers` / `common` の新設を安易な解決策にしない。
- package split を提案する場合は、API、依存方向、test boundary、import cycle の観点を必ず含める。
