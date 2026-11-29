---
name: prisma-data-boundary-change
description: Prisma のスキーマ、クエリ、トランザクション、データ移行、日付や集計の境界を変更するときに使う。既存データと読み書きの利用側を確認し、その案件のサーバー側データアクセス設計に沿って検証する。
---

# Prisma Data Boundary Change

対象案件でサーバー側のどこが Prisma を呼び、権限、トランザクション、日時変換、DB 行からの変換を担当するか確かめる。

## Hard rules

- Prisma client と DB の認証情報はサーバー側に置く。既存のデータアクセス境界に従い、repository 層のある案件ではその層を通す。
- 利用側に返すデータは必要なフィールドに絞り、案件で担当する箇所で変換する。
- 書き込みのトランザクション境界を明示する。監査ログを持つ案件では、その記録と書き込みがどう対応するか確認する。
- migration を runtime / request path で実行しない。
- Neon 等で実行時と移行時の接続方式を分けている場合は、その案件の設定に従う。
- Date / timezone / month range 変換の owner を散らさない。
- generated Prisma type をそのまま domain contract にしない。

## 変更前に確認する契約

- Prisma schema、migration、DB constraint、seed/bootstrap、永続化形式を変更するときは、`shared-contract-change` で既存データと読み書きする箇所への影響を確認する。調査依頼はここで結果を報告する。実装依頼は同じ作業で必要な変更と検証に進める。
- repository の変更が利用者に見える挙動、権限、監査、日付範囲、集計結果に及ぶ場合は、該当する呼び出し元を確認する。
- transaction を分けないと実装できない、または transaction を広げる必要がある場合は boundary design に戻る。
- test を通すためだけに production repository API や reset hook を増やしそうな場合は test boundary を見直す。

## 適用するケース

- Prisma schema、model、relation、index、constraint、migration を追加・変更する。
- repository interface / implementation / fake repository / test-support を触る。
- transaction、audit log、create/update/delete、upsert、bulk operation を触る。
- Date、timezone、month range、day boundary、ordering、pagination、aggregation を扱う。
- Neon runtime pooled URL / migration direct URL、bootstrap、seed を扱う。
- Prisma row から domain / application / view model への mapping を追加・変更する。

## 適用しないケース

- DB に触れない pure domain logic。
- Next.js Server Action / UI boundary が主対象の作業。この場合は `nextjs-boundary-change` を使う。
- TypeScript contract / parser が主対象の作業。この場合は `typescript-contract-design` を使う。
- DB client、connection、cache、singleton などの lifecycle だけが主対象の作業。この場合は state lifecycle の owner / initialization / cleanup を別に整理する。

## Workflow

### 0. Data boundary inventory

- 変更する model / repository method / query / transaction / audit / migration を列挙する。
- read path、write path、error path、permission path、audit path を確認する。
- Prisma row、repository input/output、domain type、view model を分類する。
- 変える contract と、意図的に変えない persisted shape / query result / ordering / Date handling を分ける。

### 1. サーバー側のデータアクセス

- 利用者の入口からクエリまでたどり、認可、入力検証、結果の変換を担当する箇所を確認する。既存のサーバー処理で直接 Prisma を使う案件では、その入口で契約を確かめる。
- 専用の repository がある場合は、その入出力と fake が呼び出し側から同じ契約に見えるか確認する。

### 2. Transaction / audit design

- transaction の開始 owner、含める write、含めない read/write を決める。
- 監査ログがある場合は、対象、実行者、変更前後の値をどこで記録するか確認する。
- partial failure、duplicate write、retry、idempotency の扱いを確認する。
- transaction 外に出すと壊れる invariant を列挙する。

### 3. Date / range / query design

- Date / timezone / work date / month range の conversion owner を決める。
- `gte` / `lt`、inclusive / exclusive、ordering、null handling を明示する。
- DB constraint と application validation の境界を確認する。
- aggregation が domain calculation と重複していないか確認する。

### 4. Migration / env design

- migration は request path / app startup で実行しない。
- Neon 等の接続プールを採用し、実行用と移行用を分ける案件では、接続先の用途を既存設定に照らして確かめる。
- generated Prisma client の更新が必要か確認する。
- seed / bootstrap は repeatability、idempotency、production safety を確認する。

### 5. Tests

- サーバー側の利用入口や実 DB のテストで結果を確認する。repository を採用している場合は、その契約テストも使う。
- transaction / audit / Date range / ordering / null handling / permission path を必要に応じて固定する。
- schema / generated code に触れた場合は generation と build を確認する。
- Prisma integration test がない場合は、省略理由と residual risk を明記する。

### 6. Self-review

- Prisma row が domain / view model に漏れていないか。
- サーバー側の利用者に返す値と、DB 内部の表現の境界が明確か。
- transaction / audit boundary が write path 全体を覆っているか。
- Date / range conversion が複数箇所に散っていないか。
- migration / generation / docs / env example の追従漏れがないか。
- fake repository が production と違う contract を持っていないか。

## Final report

調査依頼では影響範囲・選択肢・検証方法をまとめる。実装依頼では、次のうち該当する項目を報告する。

- 変更した model / repository / query / transaction / migration
- データアクセスを担当する箇所と呼び出し元
- Prisma row / domain type / view model mapping
- transaction boundary
- audit log boundary
- Date / timezone / range owner
- migration / generated / env / docs 追従
- 実行した test / command
- 残した data boundary risk

## Style constraints

- DB 認証情報やサーバー専用の client をブラウザーの配信物に含めない。
- generated Prisma type を便利な shared contract にしない。
- transaction を「とりあえず広げる」または「とりあえず外す」で解決しない。
- 残る risk は model / repository method / query / migration 単位で示す。
