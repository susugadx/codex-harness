# Implementation Section Template

````md
## N. <Section Title>

### Purpose

TODO: この section で実現することを書く。

### Non-goals

TODO: この section でやらないことを書く。

### Current source findings

TODO: 最新ソースから確認した現状を書く。

含める観点:

- current owner
- current data / request / runtime / UI / report / status format
- existing tests
- source of truth
- known constraints

### Design contract

TODO: 実装で守る設計契約を書く。

例:

- どの利用者・操作・データが変わるか
- 判断を担当する箇所と、その結果を使う経路
- 維持する互換性と確認方法

### Safety gates

TODO: 適用してよい条件を書く。

入力や既存データの状態、実行権限、失敗時の扱いなど、その工程を安全に行うために実際に必要な条件を選ぶ。データ移行なら、変換対象と再実行時の扱いが例になる。

### Behavior / output format

利用者から観測できる入出力を具体例で書く。保存形式を変える場合は、入力となる旧形式と期待する新形式を示す。

### Report / status

結果を観測する場所と必要な指標を書く。圧縮機能であれば削減バイト数や推定削減トークン数、データ移行であれば変換件数と失敗時の記録が例になる。

### Tests

TODO: 最低限のテストを書く。

変更で影響する入口から、正常時・失敗時・境界条件の入力と期待結果を選ぶ。互換性を維持する場合は既存データまたは呼び出し元も含める。

### Implementation owner candidates

TODO: 最新ソースから確認した候補を書く。

- 対象機能の実装、主な呼び出し元、既存テストのパス
- 結果を反映する資料・生成物があれば、その生成元

### Open decisions

TODO: 本当に未確定な点だけを書く。

実装者に委ねる命名・配置判断はここに入れず、plan 全体の `Implementer Freedom` に分ける。
````
