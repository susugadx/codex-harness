# <Feature> Implementation Master Plan

この文書は Codex Goal でまとめて実装するための内部実装仕様書である。
公開 docs ではなく、実装前の設計・壁打ち・handoff の source of truth として使う。

## 0. Purpose

TODO: この計画書で実装したいことを 3-8 行で書く。

含める観点:

- 対象機能
- 解決したい問題
- 影響する利用者、操作、データ
- 当初の目的と承認済み変更、その根拠を確認できる参照先
- 各目的を受け持つ工程・成果・確認操作と Goal の完了条件

## 1. Current State / Implemented Preconditions

TODO: 現在すでに実装済みの前提を書く。

書く内容:

- 既存機能
- 既存 contract
- 既存 tests / report / status / config surface
- 今回変えない前提

## 2. Global Contracts

今回変える挙動・データと、維持する互換性を、依頼・既存仕様・利用側の根拠とともに書く。各契約について確認方法を挙げる。

例として、DB 移行なら、旧レコードが新形式でどう読めることを確かめるか、移行中に許される読み書きは何かを記す。

## 3. Non-goals

今回やらないことを書く。

注意:

- non-goals は section ごとの非目的よりも広いものを書く。
- 「今回やらないが将来やるかもしれない」は Open decisions / Follow-up に分ける。
- 実装者が誤って scope を広げやすいものを明示する。

## 4. Source Findings

最新ソースから確認したことを書く。
ここは推測を書く章ではなく、実際に source / tests / docs / generated files を読んで確認できた事実を書く章である。
確認していない場合は、確認したふりをせず `not checked` または `source investigation pending` と書く。

書く内容:

- 現在の owner
- source of truth
- request / runtime / persistence / UI / status / report path
- relevant tests
- docs / generated / config metadata
- package boundary の注意

## 5. Responsibility Boundaries

責務境界を整理する。

書く内容:

- pure logic owner
- orchestration owner
- I/O owner
- state / persistence owner
- config / policy owner
- report / status owner
- docs / generated owner
- test helper / fixture owner

必要なら、以下のように系統を分ける。

```text
<family A>: <対象、性質、owner>
<family B>: <対象、性質、owner>
```

## 6. Implementation Priority

実装候補の優先順位を書く。

```text
1. <section name>
2. <section name>
3. <section name>
```

各 section は、できれば独立して focused test できる単位にする。
ただし差分を小さくすること自体を目的にしない。

## 7. Implementation Sections

以下の section template を使って、実装領域ごとに章を作る。
章の厚さはタスクに合わせて調整してよい。
大規模実装では厚い section を標準形として扱い、安全契約、責務境界、テスト観点を短縮しすぎない。

```md
## N. <Section Title>

### Purpose
### Non-goals
### Current source findings
### Design contract
### Safety gates
### Behavior / output format
### Report / status
### Tests
### Implementation owner candidates
### Open decisions
```

## 8. Mode / Policy / Defaults

mode / policy / default / compatibility を整理する。

書く内容:

- public mode
- internal mode
- default
- compatibility behavior
- 複数の実行モードがある場合に、その違いと切り替え条件
- status 表示
- config / env override
- default ON / opt-in / fallback の判断

## 9. Config / Docs / Generated Metadata Surface

公開または internal config surface を整理する。

書く内容:

- config key
- env override
- 設定の入力経路と、利用者向け説明の場所
- README
- generated metadata
- migration / backward compatibility
- default

## 10. Report / Status / Observability

利用者または運用者が結果を確かめる場所と、その観測値から判断できることを書く。例として、DB 移行なら移行件数と失敗したレコードの扱い、圧縮機能なら削減バイト数や推定削減トークン数が候補になる。対象機能に必要な指標だけを選ぶ。

## 11. Tests

テスト方針を書く。

利用者の入口ごとに、入力、期待結果、観測方法を書く。今回の契約に関係する正常系・境界値・失敗時の挙動・旧データとの互換性を選ぶ。

## 12. Verification Commands

対象プロジェクトで実行できるコマンドを、実行場所と期待する結果とともに書く。対象に絞ったテストと、必要なビルド・生成・CI の検証を選ぶ。

## 13. Goal Handoff Policy

### 目的

この master plan は Codex Goal でまとめて実装するための仕様書である。

実装では、この文書の安全契約と責務境界を守りつつ、最新ソースコードに合わせて自律的に設計・リファクタリング・テスト追加を行う。

細かい package 名、helper 名、report field の持ち方、status 表示の組み立て方は、既存コードの責務境界と命名規則に合わせて判断してよい。

この master plan を Codex Goal に渡す前に、全体の整合性も確認する。

実装差分が大きくなることは許容する。
ただし、検証単位・責務境界・報告単位は分ける。
大きな差分になっても、以下が追える状態にする。

- 実装順と工程間で共有する契約
- 各工程が変える挙動・データと、その利用側
- テスト、実装後の影響確認、必要な整理

そのため、Goal 投入前に以下を master plan 上で固定する。

- 実装順
- 共通禁止事項
- cross-section invariant
- 検証・報告単位
- required verification matrix

### 実装中に仕様と最新ソース構造が衝突した場合

実装中に仕様と最新ソース構造が衝突した場合は、以下の方針で解決する。

計画で合意した結果と互換性を守り、実装の配置は最新のソースに合わせる。仕様と実データが食い違う場合は、その影響と判断が必要な箇所を示す。レビューが工程に含まれる場合は、引き継ぐ差分と検証結果を記録する。

## 14. 実装順と最終確認

大規模な実装では、先行整理、機能の実装、最終確認を分けて、各段階で確認する契約を示す。

目的は差分を小さくすることではない。
目的は、責務境界を保ち、テストしやすくし、Codex Review で指摘されやすい境界漏れ・重複・影響漏れを事前に潰すことである。

### Phase 0: pre-implementation refactor / test foundation

本格実装に入る前に、必要な範囲で事前リファクタリングを行う。

この phase では、機能追加そのものよりも、追加実装を安全に受け止めるための境界整理とテスト土台を優先する。

対象例:

- 本命変更で同じ判断を二重に書くことになる箇所を特定する
- 既存の挙動を確かめるテストを、変更前に実行できるようにする
- 実装を妨げている依存関係やテスト準備を必要な範囲で整理する

この phase では既存挙動を変えない。
挙動変更が必要になった場合は、仕様に沿った機能実装 phase で扱う。

### Phase 1-N: implementation phases

Phase 0 の土台の上で、section ごとの仕様に沿って実装する。

実装中に責務境界が悪化した場合は、その場で必要なリファクタリングを行ってよい。
小さく逃げるより、後続実装とレビューに耐える構造を優先する。

差分が大きくなることは許容する。
ただし、report / status / test の観測単位は分かるように保つ。

### Phase Final-A: impact audit / review-hole sweep

変更した契約ごとに、影響を受ける入口と観測結果を確かめる。保存形式を変えた場合は旧データの読み込み、手動と自動の両方が使う機能ならそれぞれの実行結果が候補になる。確認する項目は今回の仕様から選ぶ。

差分が生んだ食い違いを確認でき、修正が Goal に含まれる場合は原因箇所を直し、同じ検証を再実行する。未確認の箇所は理由を記録する。

最終確認では、今回の変更によって判断が重複した箇所や、責務の混在でテストしにくくなった箇所も確認する。具体的な問題が見つかったら、その箇所に限って挙動を保つ整理を行い、関係するテストを再実行する。

予定した検証の成功と差分上の問題の解消に加え、冒頭の目的と承認済み変更に戻る。各目的を利用入口から対象版の成果・検証根拠に照らし、計画から漏れた必須の成果も許可内で補って再確認する。必須の成果が未達・未確認なら全体を完了にしない。共通ハーネスでは「開発目標全体の進め方」の受入に従う。ユーザーやリポジトリが独立したリファクタリング工程を指定している場合に限り、その対象と完了条件をここに記載する。

## 15. Implementer Freedom

以下は設計上の未確定点ではなく、実装時に既存コードの命名規則・責務境界・リファクタ後の形に合わせて決めてよい。

- package / helper / function / type の最終名
- 外部契約を保つ内部実装の分け方
- テストデータとテスト用 helper の配置

ただし、以下の設計契約は変更しない。

- TODO: 変更不可の契約を書く。

## 16. Open Decisions

本当に未確定な点だけを書く。

- TODO

## 17. Goal Prompt

Goal に渡す短い prompt を書く。

```text
/goal Implement <plan-path> end to end.

Treat that file as the source of truth. Before completion, verify each original objective, as amended by approved changes, against actual results and evidence. Re-read it after resume or context compaction. Preserve all global contracts, non-goals, safety gates, and verification requirements. Follow the user's scope and applicable approval rules for commits, pushes, pull requests and conditional merges. Planning alone does not authorize implementation.
```
