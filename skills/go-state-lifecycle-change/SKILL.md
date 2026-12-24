---
name: go-state-lifecycle-change
description: Go で registry、cache、ledger、session/runtime state、history、active context、provider chain state、global variables、singleton、test registry など共有状態を追加・変更する場合に使用する。state owner、initialization owner、cleanup owner、test isolation、t.Cleanup、t.Parallel 禁止条件、caller 経由 contract test を明確にする。
---

# Go State Lifecycle Change

この skill は、Go の共有状態や lifecycle を扱う変更で、状態汚染、初期化順序依存、test leak、global registry 汚染を防ぐための workflow を追加する。
目的は、状態をどこで作り、誰が所有し、いつ破棄し、どの caller contract で使うかを明確にすること。

## Hard rules

- テストごとに独立した状態を作る。グローバルの変更が必要な場合は元の値を退避し、`t.Cleanup` で復元する。
- 同じ状態を読み書きするテストが並行して走らないことを確かめる。対象テスト自身に加え、親テストや別ケースの `t.Parallel` も確認する。
- state owner / initialization owner / cleanup owner を明示する。
- unit test だけでなく lifecycle / caller 経由の contract test を検討する。
- cache / registry / singleton の fallback で壊れた状態を隠さない。

## Stop conditions

- state lifecycle の変更が user-visible behavior、persistence、serialization、config default、provider runtime behavior に波及する場合は中断し、`shared-contract-change` として扱う。
- 既存の失敗に見えても同じ初期状態と操作で旧版と比べる。今回の回帰と修正を依頼された既存問題は原因から直して再検証する。範囲外の問題や未確認の差は根拠と影響を親に返す。停止条件を守り、許可内の作業は続ける。
- global state を残さないと実装できない場合は、理由と代替案を出してから続ける。
- test isolation のためだけに production interface / wrapper が増えそうな場合は、依存方向と owner を見直す。

## 適用するケース

- registry、cache、ledger、store、session state、runtime state、history、active context を追加・変更する。
- provider chain state、model catalog state、tool registry、review registry を扱う。
- global variable、singleton、package-level mutable map / slice / pointer を追加・変更する。
- tests が shared registry / global config / package-level state を mutate する。
- initialization order、cleanup、reset、reload、snapshot、restore の owner を決める。
- manual path と background / automatic path で同じ state を読む。

## 適用しないケース

- immutable constant / table の追加のみ。
- 関数内だけで閉じる local state。
- persisted state / serialization format の変更が主目的の作業。この場合は `shared-contract-change` を優先する。
- package split / move が主目的の作業。この場合は `package-boundary-refactor` を使う。

## Workflow

### 0. State inventory

- 追加・変更する state を列挙する。
- mutable / immutable、global / instance、persisted / in-memory、local / remote を分類する。
- state owner、initialization owner、cleanup owner を明示する。
- read path、write path、reset path、reload path、error path を確認する。

### 1. Lifecycle design

- state を constructor / factory / dependency injection / context / explicit store のどれで渡すか決める。
- package-level global を避けられるか確認する。
- グローバルが必要な場合は、初期値、復元時点、同じ状態を使うテストと並行処理を特定する。
- cache / registry の invalidation、refresh、unknown key、duplicate registration の扱いを決める。
- manual path と automatic path が同じ source of truth を使うか確認する。

### 2. Concurrency and cleanup

- concurrent read/write がある場合は owner と synchronization を確認する。
- lifecycle が goroutine、timer、context cancellation、file handle、HTTP client を持つ場合は cleanup owner を決める。
- テストで取得した資源や置き換えた状態は `t.Cleanup` などで復元する。復元だけでは同時アクセスは防げないので、並列な親・兄弟テストから同じ状態に到達する場合はケースごとのインスタンスに分ける。

### 3. Implementation

- isolated instance を作れる constructor を優先する。
- production global を test helper の前提にしない。
- reset-only API を production public surface に増やす場合は理由を書く。
- fallback / default / nil map / empty state で lifecycle bug を隠さない。
- state read/write の source of truth を一箇所に寄せる。

### 4. Tests

- isolated instance の unit test を優先する。
- lifecycle / caller 経由の contract test を置く。
- reset / cleanup / reload / duplicate registration / unknown key / error path を必要に応じて固定する。
- グローバルを変える例外的なテストでは、復元できることと、変更中に並行する別テストから観測されないことを確かめる。

### 5. Self-review

- state owner、initialization owner、cleanup owner が曖昧に残っていないか。
- production global state を tests が汚していないか。
- test-only reset API が production contract に漏れていないか。
- manual / automatic、read / write、success / error path が別 source of truth になっていないか。
- concurrency、cleanup、context cancellation、resource close の責務が漏れていないか。

## Final report

次は省略しない。

- 追加・変更した state
- state owner / initialization owner / cleanup owner
- global を避けた方法、または global が必要だった理由
- read / write / reset / reload path
- test isolation 方針
- `t.Cleanup` / `t.Parallel` の扱い
- lifecycle / caller 経由で固定した contract
- 実行した test / command
- 残した lifecycle risk

## Style constraints

- state を「便利な package global」に逃がさない。
- test の都合を production API に漏らさない。
- cleanup 不明の状態を増やさない。
- 「あとで reset」ではなく、残すなら state / owner / test 単位で risk を示す。
