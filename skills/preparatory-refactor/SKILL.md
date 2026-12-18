---
name: preparatory-refactor
description: 機能追加や修正をそのまま行うと同じ判断を複数経路に書くことになる場合に、挙動を保って先に責務を整理する。重複する判断と影響する呼び出し元を特定して使う。
---

# Preparatory Refactor

この skill は、本命実装の前に必要な構造整理を行うための workflow を追加する。
本命変更をそのまま入れると、どの判断をどの経路に二重に実装することになるかを特定する。その重複を避けるために必要な範囲を、既存の挙動を保って先に整理する。

## 目的

- 本命実装を正しい owner に置けるようにする。
- 長い関数や巨大 file に新しい分岐を足して責務混在を悪化させない。
- 重複した policy 判断や source of truth の分散を整理する。
- behavior change と structural cleanup を混ぜすぎない。
- 次の変更でまた同じ場所に条件分岐を足す流れを減らす。

## 適用するケース

- 手動と自動の処理など複数の呼び出し元に、同じ新しい判断を足す必要がある。
- 既に分散した判定を一か所に寄せると、本命変更を一度の修正で全経路に反映できる。

## 適用しないケース

- typo、comment-only、純粋な rename。
- focused な小さい関数に自然に入る変更。
- 今回の本命変更と無関係な大規模整理。
- 「きれいにしたい」だけで、今回の変更リスクを下げていない整理。
- production contract の変更が主目的の場合。この場合は `shared-contract-change` を優先する。
- テスト構造や test helper の整理が主目的の場合。この場合は `test-boundary-refactor` を優先する。

## Workflow

### 0. 分類する

- preparatory refactor が必要な理由を短く述べる。
- 本命実装と構造整理を分けるか、同じ diff に含めるかを決める。
- shared contract に触れるなら `shared-contract-change` も使う。
- test file / test helper 境界が主対象なら `test-boundary-refactor` も使う。

### 0a. 先に整理する理由を確かめる

本命変更に必要な判断と、そのまま実装した場合に重複する呼び出し元を挙げる。既存の担当箇所への変更で全経路を満たせる場合は、そこで本命変更を進める。

### 1. 現状の混在を確認する

編集前に必要な範囲で次を確認する。

- 追加予定の責務
- 現在の owner
- 長い function / 大きい file / package boundary
- callers / call direction
- 重複した policy 判断
- I/O、state update、formatting、pure logic の混在
- 既存 tests
- 現在の folder / package が表している owner と、実際に含んでいる責務のズレ

### 1a. 設計の穴 / 責務不明の兆候を探す

次の兆候から、本命変更で判断が重複する具体的な箇所を探す。ファイルの大きさや構造上の好みだけでは先行整理を始めない。

- ownerless decision: どの module が判断を owner するか不明で、call site ごとに判断している。
- split source of truth: 同じ default / override / fallback / validation / threshold が複数箇所にある。
- orchestration leak: 高レベルの flow が provider、I/O、state、formatting、retry など低レベル詳細を知りすぎている。
- domain logic in utility: `utils` / `helpers` / `common` に domain policy や config/runtime 判断が逃げている。
- state ownership drift: local state / remote state / persisted state / cache / session の owner と lifecycle が曖昧。
- write/read asymmetry: 書き込み path と読み込み path、保存 path と表示 path、runtime path と warning path が別の判断をしている。
- manual/auto divergence: manual command path と auto/background path の分岐が意図なくズレている。
- boolean/primitive trap: `bool`、`string`、map、option が増えすぎて、呼び出し側が policy を推測している。
- test-only contract: production の contract が明文化されず、テスト fixture や assertion helper だけに期待挙動が埋まっている。
- import-cycle workaround: import cycle 回避のためだけの薄い wrapper や不自然な interface が増えている。

### 2. 変えない contract を明確にする

基本は behavior-preserving に閉じる。

- user-visible behavior を変えない。
- public API / config / serialization を変えない。
- error message / output format を変えない。
- state / migration / external I/O を変えない。
- 変える必要がある場合は、本命変更または shared contract change として扱う。

### 3. refactor 方針を決める

必要なものだけ選ぶ。

- 名前を domain の言葉に寄せる。曖昧な `handle` / `process` / `helper` 名を、判断している contract や責務が分かる名前にする。
- 関数を分ける、または戻す。長い関数から pure logic、I/O、formatting、state update を分け、薄すぎる wrapper は inline も検討する。
- コードの置き場所を変える。helper / util に逃げた domain logic を owner module に戻し、call site に漏れた低レベル詳細を owner 側に寄せる。
- 条件分岐を整理する。default / override / fallback / unknown、provider / adapter / config 差分、policy 判断の source of truth を寄せる。
- データ構造を直す。引数が増えすぎた関数は request/options struct を検討し、意味の薄い struct はほどき、primitive な `string` / `bool` に domain type が必要か確認する。
- 副作用を隔離する。filesystem、HTTP、DB、cache、clock、state update、UI formatting を pure logic から分ける。
- 状態管理を整理する。mutable state を減らし、lifecycle を明確にし、local state / remote state / persisted state を混ぜない。
- エラー処理を整理する。validation error、transport error、retryable error、fallback 条件、partial update の扱いを分ける。
- 予定する整理に関係する抽象化を点検する。互換層を取り除く場合は、利用側とサポート対象の移行完了を確認する。
- テスト容易性を上げる。pure logic の切り出し、fixture / setup / assertion helper の分離、production 実装詳細のテスト側複製の削減を検討する。テスト構造が主対象なら `test-boundary-refactor` を使う。
- 古い移行処理や公開ヘルパーの削除は、本命変更の準備に必要で、外部の呼び出し元と既存データへの影響を確認できたものに限る。
- resource / error path を整理する。timeout、memory、token、request size、cache、pricing 判断を source of truth に寄せ、warning path と actual request path がズレないようにする。

### 3a. 実施 / 分離を判断する

preparatory refactor は、単なる候補出しで終わらせない。次で判断する。

- 実施する: 本命変更の owner graph 内で、外部挙動を変えず、focused verification で確認できる整理。
- 分離する: public contract、config、serialization、state lifecycle、security boundary、package split、test boundary が主目的になり、専門 Skill の workflow が必要な整理。
- 残す: 今回の本命変更と関係しない既存負債。残す場合は file / function / helper 単位で理由を書く。

必要な整理の検証が別 task 規模なら、本命の計画に検証まで組み込む。

範囲が広がること自体は分離理由にしない。今回の owner graph 内で閉じられるなら、必要な caller / tests まで追って実施する。

### 3b. folder / package boundary を判断する

file 分割で足りるか、新しい folder / package が必要かを先に判断する。

- 同じ package 内の file 分割で、owner、依存方向、test boundary が十分に読みやすくなるなら package は増やさない。
- 新しい package を作るのは、独立した owner、安定した小さい API、自然な依存方向、focused tests を持てる場合に限る。
- package を切る前に、export が必要な型・関数、import cycle のリスク、既存 tests / fixtures / test helpers の移動範囲を確認する。
- 新しい folder 名は技術分類ではなく責務を表す。`utils`、`helpers`、`common` のような曖昧な逃げ場を増やさない。
- package 分割によって export が大量に必要になる場合は、境界が早すぎるか、owner の切り方が誤っている可能性を疑う。
- 移動だけで挙動を変えない場合でも、callers、tests、docs、generated code、tooling path への参照漏れを確認する。

### 4. 実装する

- behavior-preserving な差分に閉じる。
- 本命の挙動変更を混ぜない。
- やむを得ず同じ diff に含める場合は、どこまでが構造整理でどこからが挙動変更か説明できるようにする。
- 新しい抽象化は、責務の owner を明確にする場合だけ導入する。
- call site ごとの例外分岐、追加の boolean option、曖昧な helper、重複 fallback で症状だけを止めない。
- owner graph 内の bounded refactor は、diff が少し広がっても実施する。見送る場合は、contract change、owner graph 外、検証不能、別 Skill 化のどれが理由か説明する。共通ハーネスでは「開発目標全体の進め方」に沿って、分離先の成果まで追う。

### 5. 実装後セルフレビュー

完了報告の前に、実際の diff を見て確認する。

- 意図せず user-visible behavior や public contract を変えていないか。
- owner / call direction / source of truth が以前より明確になっているか。
- helper や util に複雑さを逃がしていないか。
- policy 判断や fallback 判断が重複して残っていないか。
- 設計の穴を薄い wrapper、boolean option、曖昧 helper に移しただけになっていないか。
- 症状が出た場所だけを patch して、原因 owner や source of truth が元のまま残っていないか。
- state owner、manual/auto path、write/read path、runtime/warning path のズレが残っていないか。
- folder / package split が owner、依存方向、test boundary を以前より明確にしているか。
- 新しい package の API が広すぎないか、import cycle 回避のための不自然な wrapper を増やしていないか。
- 本命実装を入れる場所が明確になったか。
- 今回の変更と無関係な整理を混ぜていないか。

### 6. 検証する

- まず既存の focused tests を実行する。
- 影響が package / module boundary に及ぶ場合は broader tests も実行する。
- テストが不足していて挙動不変を確認しにくい場合は、characterization test を追加するか、確認できない理由を明記する。

## 報告時に含める内容

必要に応じて簡潔に含める。

- preparatory refactor と判断した理由
- 明確にした owner / boundary
- 最小差分ではなく bounded refactor が必要だった理由、または最小差分で十分と判断した理由
- 意図的に変えなかった contract / behavior
- 本命実装がどこに置けるようになったか
- 実行した verification
- 残る負債がある場合は file / function / helper 単位で具体的に示す

## Style constraints

- refactor を名目に、今回の behavior と無関係な大規模整理を混ぜない。
- 関数を分けるだけで責務混在が残る場合は不十分とみなす。
- 薄い wrapper や曖昧な util を増やして整理したことにしない。
- 「あとで整理」ではなく、残すなら具体的な対象を示す。
