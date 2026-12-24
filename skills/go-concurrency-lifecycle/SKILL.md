---
name: go-concurrency-lifecycle
description: Go の goroutine、channel、context、タイマー、バックグラウンド処理を追加・変更するときに使う。終了を通知する方法、待機を解除する経路、後始末を確かめる。
---

# Go Concurrency Lifecycle

この skill は、Go の並行処理で goroutine leak、cancel 漏れ、channel close owner 不明、race、cleanup 漏れを防ぐための workflow を追加する。
目的は、並行処理を「動く」だけでなく、誰が起動し、誰が止め、どの lifecycle contract で安全に閉じるかを明確にすること。

## Hard rules

- goroutine を起動する owner と停止する owner を明示する。
- `context.Context` を無視しない。cancel / timeout / deadline の owner を決める。
- timer / ticker / response body / stream / subscription は必ず cleanup owner を持つ。
- channel の close を終了通知に使う場合は、すべての送信が終わったと判断して閉じる担当を一つに決める。
- send / receive で待機する箇所と、終了やキャンセル時にそこから戻れる条件を確認する。
- goroutine leak を test で見逃さない。
- shared state に触る場合は `go-state-lifecycle-change` も使う。
- external I/O と絡む場合は timeout / size limit / cancellation を確認し、必要なら `security-boundary-change` も使う。
- race を疑う変更では `go test -race` を検討する。

## Stop conditions

- cancellation / cleanup owner が決まらない場合は実装を続けない。
- race 回避のために global lock、buffered channel、sleep、retry loop を足すだけになりそうな場合は design に戻る。
- 既存の失敗に見えても同じ入力と停止順で旧版と比べる。今回の回帰と修正を依頼された既存問題は原因から直して再検証する。範囲外の問題や未確認の差は根拠と影響を親に返す。停止条件を守り、許可内の作業は続ける。
- goroutine / stream / background task の lifecycle が user-visible behavior、provider runtime behavior、state lifecycle に波及する場合は `shared-contract-change` として扱う。
- test を安定させるためだけに production sleep / timeout / hook を増やしそうな場合は中断して test boundary を見直す。

## 適用するケース

- goroutine、channel、worker、background task を追加・変更する。
- context cancellation、timeout、deadline、cancel propagation を触る。
- timer、ticker、retry loop、polling、debounce、rate limit を追加・変更する。
- mutex、RWMutex、sync.Once、atomic、WaitGroup、errgroup を追加・変更する。
- streaming response、provider/tool 並列実行、progress/event stream を触る。
- shutdown、cleanup、close、drain、flush、cancel の owner を決める。
- test が goroutine、time、channel、context、race に依存する。

## 適用しないケース

- 完全に同期的な pure logic。
- local 変数だけで閉じる小さな処理。
- shared state だけが主対象の作業。この場合は `go-state-lifecycle-change` を優先する。
- external input / I/O boundary の security が主対象の作業。この場合は `security-boundary-change` を優先する。
- package split / move が主目的の作業。この場合は `package-boundary-refactor` を使う。

## Workflow

### 0. Concurrency inventory

- 起動する goroutine / worker / stream / timer / ticker / lock / channel を列挙する。
- start owner、stop owner、cleanup owner を明示する。
- input、output、error、cancel、close、drain の path を確認する。
- shared state、external I/O、provider runtime、user-visible output への接続を確認する。
- 変えない behavior / ordering / timeout / error handling を明示する。

### 1. Lifecycle design

- `context.Context` の親子関係、cancel owner、timeout / deadline owner を決める。
- goroutine が終了する条件を列挙する: success、error、cancel、EOF、timeout、caller shutdown。
- channel の送受信とバッファの役割を決める。close を待つ受信側がある場合は誰がいつ閉じるか、context で終了する場合は待機中の送受信がどう戻るかを確かめる。
- timer / ticker / stream / response body / subscription の stop / close / cleanup を決める。
- error propagation と partial result の扱いを決める。
- ordering が contract か implementation detail か分ける。

### 2. Synchronization design

- shared state がある場合は、owner と synchronization を決める。
- lock の範囲、lock order、defer unlock、copy / snapshot の必要性を確認する。
- atomic / sync.Once を使う場合は、初期化 owner と reset 不可の contract を明示する。
- sleep で race を隠さない。signal、context、channel、fake clock、test hook のどれが適切か判断する。

### 3. Implementation

- goroutine 起動箇所の近くに shutdown / cleanup path を置く。
- context cancel、ticker stop、body close、stream close、worker wait を漏らさない。
- channel を閉じる設計では、送信終了後に一つの担当が閉じる。
- error path でも cleanup が走る構造にする。
- shared state の read/write source of truth を散らさない。
- test 専用の sleep / hook を production contract に漏らさない。

### 4. Tests

- success / error / cancel / timeout / shutdown path を必要に応じて固定する。
- 想定する終了通知のあと goroutine が戻ることをテストする。close / drain を契約に含む場合はその完了を、キャンセルを使う場合は待機が解除され後始末されることを確認する。
- flaky な sleep 依存 test を避け、signal / fake clock / context / channel で同期する。
- shared state に触る場合は lifecycle / caller 経由の contract test を置く。
- race の疑いがある場合は focused な `go test -race` を検討する。

### 5. Self-review

- goroutine / timer / stream / response body の cleanup owner が漏れていないか。
- context が作られたまま cancel されない path がないか。
- close を使う場合は担当が一つか。使わない場合は合意した終了条件で処理が戻るか。
- send / receive が cancel 時に block しないか。
- lock の範囲が広すぎないか、lock order が不明でないか。
- sleep、buffered channel、retry loop で race を隠していないか。
- tests が timing に依存して flaky になっていないか。

## Final report

次は省略しない。

- 追加・変更した concurrency primitive
- start owner / stop owner / cleanup owner
- context cancel / timeout / deadline の owner
- channel の送受信と終了通知の方法
- goroutine / stream / timer / ticker の終了条件
- shared state synchronization
- success / error / cancel / timeout / shutdown path
- 実行した test / command、`-race` 実行有無
- 残した concurrency risk

## Style constraints

- sleep で並行処理の問題を隠さない。
- channel や context を「便利な通知口」として owner 不明のまま増やさない。
- cleanup 不明の goroutine / stream / timer を残さない。
- 「あとで race を見る」ではなく、残る risk は goroutine / channel / state / test 単位で示す。
