---
name: post-implementation-refactor
description: 実装とテストの後で、直前の差分が生んだ判断の重複、責務の混在、テストの実装依存を、外部挙動を保って整理するときに使う。計画やリポジトリが明示した実装後の構造確認にも使える。
---

# Post Implementation Refactor

ユーザーや計画が実装後の構造確認を指定した場合、または今回の差分に解消すべき構造上の問題を特定した場合に使う。対象は直前の差分と、それに直接関係する実装・テストに絞る。

既存の計画が Final-B（包括的な構造確認）を指定している場合は、指定範囲の production code と test code を確認する。編集の要否は、見つかった問題と計画で合意した完了条件で判断する。

## Purpose

- 直前 diff に増えた局所パッチ臭を確認し、behavior-preserving に整理する。
- wrong owner に入った判断ロジックを responsibility owner へ寄せる。
- duplicate source of truth を増やした差分を、単一の owner / source of truth に寄せる。
- default / fallback / validation / serialization / execution policy / state transition の重複や分散を減らす。
- fake runner / test helper / fixture に concrete implementation policy が漏れていないか確認する。
- 構造確認の結果、対象の責務とテストが既に分かれていれば、確認した根拠を短く報告して完了する。

## When to use

- ユーザーまたは計画が、実装済み差分の構造確認・整理を求めている。
- 同じ判断が呼び出し側と定義側に重複した、または同じ helper が異なる意味の値に誤って共通の扱いを適用するなど、今回の変更による問題を特定した。
- 新しいテストが production の判断を複製し、その判断が壊れてもテストが通るなど、実装とテストの結び付きに具体的な問題がある。

## When not to use

- まだ実装が終わっていない。
- 実装前に構造整理する場合。この場合は `preparatory-refactor` を使う。
- shared contract change かどうかを判定したい場合。この場合は `shared-contract-change` を使う。
- read-only review したい場合。この場合は `strict-diff-review` を使う。
- 既知バグの原因調査が目的の場合。この場合は `bug-investigation` を使う。
- typo / comment-only / owner が明確な単一ファイル修正。
- 大規模再設計や unrelated cleanup。
- レビュー finding の修正を行う task。

## Hard rules

- 新機能追加禁止。
- 外部挙動変更禁止。
- 仕様変更禁止。
- unrelated cleanup 禁止。
- テストを弱めること禁止。
- 整理に入る前に既存の期待結果を確かめる。整理中に挙動が変わったときは同じ入力を変更前後に通す。
- refactor 対象は直前 diff とその周辺 owner に限定する。
- Final-B comprehensive mode では「周辺 owner」を狭く解釈しない。直前 diff が触った package、direct callers、sibling implementations、test/fake/fixture/helper、generated/docs/config の source-of-truth chain までは対象に含める。
- ファイルの行数や helper の追加は調査の手掛かりにする。分割・抽出を行う条件は、それによって今回の差分にある具体的な問題を解消できること。
- テストの setup、fixture、assertion が混ざり、挙動の検証を妨げている場合は、該当するテストに `test-boundary-refactor` を使う。
- behavior-preserving に実施できる `MUST` refactor は final report 前に実施する。
- `MUST` refactor が外部挙動変更を必要とする場合は、この skill の対象外として別タスク化を報告する。
- 必要な整理は、直接影響する呼び出し元とテストまで反映する。独立した改善は `SHOULD` として今回の対象から分ける。
- refactor 不要と判断する場合は、owner / source of truth / diff 根拠を示す。
- 今回の整理が生んだ回帰は、担当箇所で元の挙動に戻し、発見した入力で確認する。整理前からある不具合は、発生条件と利用者への影響を記録する。
- patch accumulation incident では、focused bugfix と test 通過だけで完了してはいけない。owner map と split/extraction/test-boundary 判定を行い、behavior-preserving に閉じられる `MUST` refactor は実施する。

## Workflow

### 0. Mode switch

最初に「ここからは実装ではなく post-implementation refactor pass」と明示する。
production diff / test diff / generated/docs/config diff / staged / unstaged / untracked を確認する。

確認コマンドの基本形:

```bash
git status --short
git diff --stat
git diff --name-status
git diff
git diff --cached --stat
git diff --cached --name-status
git diff --cached
git ls-files --others --exclude-standard
```

### 1. Diff inventory

直前 diff を短く整理する。

- 変更ファイル
- production / test / docs / generated / config の分類
- 変更された責務
- 追加された分岐 / helper / config / fallback / validation / serialization / execution policy / test fixture
- 直接 caller / references
- test owner / fixture owner
- Final-B comprehensive mode では、production diff と test diff を別々に inventory し、両方に対して owner / source of truth / helper boundary を確認する。
- 新規または変更された helper / classifier / placeholder / strategy / fallback / state field / report field / status line / fixture / fake / assertion helper / table test を列挙する。
- 影響範囲は「差分に出たファイル」だけで打ち切らない。direct callers、sibling helpers、同じ enum/reason/status を扱う file、同じ test helper を使う test file を `rg` で確認する。

### 1.5 Final-B scope expansion

Final-B comprehensive mode では、リファクタリング scope を必要以上に怖がらない。

- 対象は current diff から到達できる owner graph と test owner graph。
- package 全体の helper / policy / fixture が今回の diff と同じ責務を持つなら確認対象に含める。
- 同じ default を決める箇所が二つある場合など、問題とその解消に必要な範囲を確認してから、呼び出し元やテストを含めて整理する。
- 途中で shared contract、security boundary、state lifecycle、package split、test boundary が主目的になると分かった場合だけ、対応 Skill へ切り替えるか別工程に分ける。
- unrelated cleanup はしない。current diff の責務と説明できない既存負債は残す。

### 1.6 Patch accumulation incident gate

同じ file / package に finding が集中した、または巨大 file に patch が蓄積した場合は、次を必ず確認する。

- finding が出た関数が本当の owner か、症状箇所に判断を足していないか。
- file / function に混在する責務を列挙できるか。
- generic helper が semantic role の違う family / surface / state を同じ strategy で処理していないか。
- file split、strategy extraction、builder/parser/formatter 分離、test split で次の finding を減らせるか。
- package split が必要か。必要な export が増えすぎるなら file split に留める理由を書けるか。

今回の差分が生んだ問題と、それを解消できる挙動不変の変更を特定したら `MUST` とする。

### 2. Local patch smell scan

直前 diff と周辺 owner で、次を確認する。

- 次に同種変更が来たとき、同じ関数、helper、call site に `if` / fallback / `-c` / special case を足す構造か。
- 判断ロジックの owner が file / function / module 単位で明確か。
- source of truth が複数箇所に分かれていないか。
- default / fallback / validation / serialization / execution policy / state transition が call site に漏れていないか。
- fake / test contract が concrete implementation の都合を知っていないか。
- test が public contract ではなく実装都合を固定していないか。
- docs / generated / config / runtime の source of truth が分かれていないか。
- helper / builder / fixture 名が責務を表しているか、曖昧な逃げ場になっていないか。
- 新しい汎用 helper が semantic role の違う family をまとめていないか。
- file を分けただけで policy owner が変わっていない、または wrong owner の private helper を別 file に逃がしただけではないか。
- classifier / reason / status / placeholder 名が複数 file に重複していないか。
- strategy 判断が call site、test helper、fake、status rendering に散っていないか。
- test helper が production policy を写経して、同じバグを見逃す構造になっていないか。
- table test が無関係な contract を同じ table に混ぜ、失敗時に壊れた責務が分からなくなっていないか。
- generated/docs/config が source of truth から機械生成されたものなら、手修正や片側更新が残っていないか。

### 2.5 Final-B audit gates

Final-B comprehensive mode では、次の gate を必ず通す。

#### Owner Relocation Gate

- 追加した logic の owner package / file / function を列挙する。
- 症状が出る caller ではなく、policy / state / serialization / rendering の source of truth に置かれているか確認する。
- file split だけでは owner relocation と扱わない。同じ package 内 private helper でも責務が混ざるなら抽出・命名・test owner を再確認する。

#### Helper Strategy Gate

- 新規/変更 helper ごとに、処理する family と strategy を列挙する。
- data-bearing / side-effect / validation / display / state / config / test fixture など意味が違う family を同じ strategy で扱っていないか確認する。
- 同じ helper が次の変更でさらに `if` を足される構造なら、strategy object / dedicated builder / owner-specific helper に分ける。

#### Test Structure Gate

- 新規/更新 test file ごとに固定する public contract を書けるか確認する。
- helper が setup / fixture / assertion / policy expectation を混ぜていないか確認する。
- production logic の分類や計算を test helper に写経していないか確認する。
- test boundary が大きく崩れている場合は `test-boundary-refactor` を併用する。

#### Report / Status / Reason Gate

- report field、status line、reason/classifier/status 名を追加・変更した場合、source of truth と formatting owner を確認する。
- counts / labels / display / clone / empty check / serialization / tests が片側だけになっていないか見る。

### 3. Refactor decision

候補を `MUST` / `SHOULD` / `NO` に分類する。

`MUST`:

- wrong owner に局所パッチが入っている。
- duplicate source of truth が増えた。
- 同種変更で同じ場所に継ぎ足す構造が残る。
- fake / test helper / fixture に concrete implementation policy が漏れている。
- default / validation / serialization / execution policy が分散した。
- 今回の review risk / sibling issue を閉じるには構造整理が必要。
- 新規 helper / fallback / placeholder / wrapper が semantic role の違う family をまとめ、次の変更で分岐が増える構造になっている。
- file split だけで owner が改善しておらず、policy owner が曖昧なまま。
- test helper / fixture / table test が production policy を写経している。
- report/status/reason/config/generated の source of truth が二重化している。
- 変更した test の setup や fixture が実装の判断を複製し、回帰を検出できない。

`SHOULD`:

- 今やる価値はあるが、今回の correctness には直結しない。
- 今回混ぜると別の contract change、別 Skill の主目的、または owner graph 外の整理になる。
- 挙動不変を確認するための検証が別 task 規模で、現在の refactor pass では安全に閉じられない。
- 既存負債として残すが、今回の owner / source of truth は説明できる。
- `SHOULD` にする場合は、なぜ `MUST` ではないのかを説明する。

`NO`:

- owner が明確。
- source of truth が一つ。
- 変更先が自然な responsibility owner。
- 次に同種変更が来ても同じ場所へ継ぎ足す構造ではない。
- test が public contract を固定している。

### 4. Refactor execution

`MUST` のみ実施する。

- 外部挙動を変えない。
- 影響範囲が広がっても、current diff の owner graph / test owner graph 内で閉じられる `MUST` は実施する。
- 判断ロジックを owner に寄せる。
- 重複 policy / default / validation / serialization / execution config を集約する。
- helper / builder / policy object へ意味のある名前をつける。
- fake / test contract と concrete implementation policy を切り離す。
- helper / strategy / classifier を分ける場合は、call site special case ではなく owner 側の意味ある API にする。
- test code の構造整理が必要なら、`test-boundary-refactor` の workflow に従って helper / fixture / assertion boundary を整理する。
- 既存テストの意味を弱めない。
- 以前からの不具合は根拠を報告する。その修正も依頼され、直前の実装差分との因果が確認できた場合は `post-implementation-impact-recovery` の手順で検証する。
- 広範囲の `SHOULD` は別タスクとして報告する。

### 5. Verification

- focused test を先に実行する。
- 変更が shared behavior に触れる場合は package-level test を実行する。
- test helper / fixture / fake を整理した場合は、影響する test owner package を実行する。
- 変更が複数の経路に及ぶ場合は、対象リポジトリが定める CI・検証コマンドを使う。必要な検証を実行できなかった場合は、理由と未確認の挙動を報告する。

## Final report

確認した範囲に応じて次を報告する。

- 対象にした直前 diff
- Final-B comprehensive mode か通常 refactor pass か
- 今回の差分と合わせて確認した呼び出し元やテスト
- `MUST` / `SHOULD` / `NO` 判定
- Final-B audit gates の結果
- patch accumulation incident gate の結果
- 実施した refactor
- 今回の差分に関係する未解決の問題がある場合は、その箇所と影響
- 明確にした owner / source of truth
- 外部挙動を変えていない根拠
- 残した `SHOULD` と、その理由
- 実行した test / command
- 残る risk

## Style constraints

- 日本語で報告する。
- 短くても実行可能な手順にする。
- `適切に`、`必要なら`、`十分に` だけで終わる完了条件を書かない。
- strict-diff-review のような read-only review に寄せない。
- review finding 修正 skill にしない。
- 大きい総合 skill にしない。
- 実装とリファクタリングを同じ skill に混ぜない。
