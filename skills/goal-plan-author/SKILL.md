---
name: goal-plan-author
description: Codex Goal に渡す長い実装計画を Markdown で作成・更新し、Goal に貼る短い引き継ぎ文を用意する。Goal 用の計画書を依頼されたときに使う。
---

# Goal Plan Author

この skill は、Codex Goal に渡すための実装計画 MD を作るための workflow である。

目的は、長い実装仕様を Goal 本文に詰め込まず、リポジトリ内の Markdown を source of truth として育てること。
この skill ではコード実装、テスト実装、commit / push は行わない。

各リポジトリの `AGENTS.md` やローカル指示があれば、それを優先する。この skill はそれらを置き換えず、Goal 用 master plan を作る手順だけを定義する。

## 使うケース

- Codex Goal に実装を任せるための計画書を新しく作る。
- 既存の Goal 用計画書に、合意した仕様や最新ソースを調べた結果を反映する。
- 計画書を参照する短い Goal 用の引き継ぎ文を作る。

## 使わないケース

- すでに実装に入る指示が出ている。
- コード変更、テスト追加、レビュー指摘修正が主目的である。
- 単なる短い TODO、メモ、issue description を書くだけで、Goal handoff 用の詳細計画ではない。
- 既存差分の read-only review が主目的である。この場合は review 系 skill を使う。
- shared contract change の preflight そのものが主目的である。この場合は `shared-contract-change` を使う。

## Workflow

### 1. Plan file の位置を決める

ユーザーが指定した path があればそれを使う。
指定がない場合は、リポジトリ内なら以下を第一候補にする。

```text
docs/dev/<feature>-master-plan.md
```

公開 docs ではなく内部実装仕様書として扱う場合は、ファイル内にもその前提を明記する。

### 2. 目的と完了条件を短く固定する

最初に以下を整理する。

- 何を実装したいのか
- 何を実装しないのか
- どの repository / package / product surface に効くのか
- 当初の目的と承認済み変更に対応する成果・確認操作、Goal で完了とみなす条件
- 実装依頼に適用される承認範囲と本人の制限（commit / push / PR / 条件付きマージ等）

未確定点が多くても、計画書作成を止めすぎない。
不明点は `Open decisions` に分け、決まっている契約と混ぜない。

### 3. 必要な範囲で最新ソースを読む

計画書に `Current Source Findings` や `Implementation owner candidates` を入れる場合だけ、必要な source / docs / tests を読む。
無差別に全体を読むのではなく、実装 owner、source of truth、既存 test、config/docs/generated surface の候補を確認する。

読む価値があるもの:

- 対象機能の現在実装
- 呼び出し元 / request path / status path / report path
- config / docs / generated metadata
- 既存 tests / fixtures
- package boundary / owner が曖昧な箇所

### 4. 共通契約と feature 固有仕様を分ける

計画書では、必ず次を分ける。

- 全 section に効く global contracts
- 特定 section だけに効く safety gates
- 非目的
- 実装者に委ねる命名・配置判断
- 未確定点

全工程に効く契約は一度だけ書く。今回変えるデータ・挙動、維持する互換性、完了を確かめる方法を依頼と現行仕様から決める。テンプレートの例を、その案件の要件として引き継がない。

### 5. 章立てはテンプレートから始める

基本テンプレートは `references/master-plan-template.md` を使う。
個別 section の追加には `references/section-template.md` を使う。
Goal に貼る短い文は `references/goal-handoff-template.md` を使う。

章の厚さは対象タスクに合わせて臨機応変に調整する。
大規模実装では厚い master plan を標準形として扱い、仕様、安全契約、責務境界、テスト、検証を無理に短くしない。
小さいタスクであっても、重要な契約や非目的を削って短く見せることを目的にしない。

テンプレートを機械的に埋めるより、対象プロジェクトの責務境界に合わせて章を統合・分割する。
ただし、巨大な空 TODO を増やすより、未確定点は短く明示する。

### 6. 実装順と検証単位を分ける

実装差分が大きくなること自体は否定しない。
ただし、計画書では以下を追えるようにする。

- 実装順
- 責務境界
- report / status / observability の単位
- focused test の単位
- comprehensive test / CI の単位
- 実装後に影響漏れを確認する範囲

「差分を小さくする」ではなく「検証と報告の単位を分ける」方針にする。

### 7. Goal handoff policy を入れる

長い計画書には、Goal 実装者向けに以下を入れる。

- この MD を source of truth として扱うこと
- context compact / resume 後に再読すること
- 最新ソースと仕様が衝突した時の判断方針
- 安全契約を弱めないこと
- 実装者に委ねる命名・配置判断
- 完了報告の項目
- 実装時の Git 操作は本人の制限と適用される承認規約に従うこと

### 8. 実装後の確認と構造整理の条件を決める

大規模実装では、先行整理とテストの土台（Phase 0）、機能ごとの実装（Phase 1-N）、変更した契約の影響確認（Final-A）を計画に含める。

最終確認では、今回の差分で判断が複数箇所に重複したか、責務の混在で意図した挙動をテストしにくくなったかを見る。具体的な問題がある場合は、対象・解消方法・検証方法を計画に含める。予定した検証で当初の目的まで裏付けられるかを確かめる。共通ハーネスでは「開発目標全体の進め方」の受入を計画に含める。

ユーザーまたは対象リポジトリが独立した構造整理の工程を指定している場合は、その範囲と完了条件を手順と handoff prompt に反映する。

### 9. 計画書の整合性チェックを行う

作成または大きく更新した後、少なくとも次を確認する。

- default / mode / policy が章間で矛盾していない
- non-goals と implementation sections が矛盾していない
- 全章を実装しても残る目的がない。計画本文と引き継ぎ文が同じ完了条件を指す
- 状態やモードを区別する条件が各章で一致する
- 今回変えるデータと、互換性を維持する読み書きの経路が明確になっている
- 結果の観測方法、テスト、検証コマンドが今回の仕様に対応する
- implementation owner candidates が最新ソースから確認できる範囲で書かれている
- 未確定点と実装者裁量が混ざっていない

### 10. 最終出力

計画書を作成・更新したら、次を報告する。

- 作成または更新した file path
- 追加した主な章
- 共通契約として整理した内容
- project / feature 固有として残した内容
- 未確定点
- Goal に貼る短い handoff prompt

## Style constraints

- 日本語で書く。ただし code / command / config key / file path は原文のままにする。
- 公開 docs ではなく内部計画書なら、その前提を明記する。
- 「実装する」と「計画書に書く」を混ぜない。
- future idea / 初期実装 / 後で検討 などの曖昧な表現は、ユーザーが確定仕様を求めている場合は避ける。
- 未確定なら `Open decisions` に入れ、確定仕様の本文に混ぜない。
- 実装者に委ねる命名・配置判断は、設計上の未確定点とは別にする。
