---
name: nextjs-boundary-change
description: Next.js App Router で Server Action、Server / Client Component 境界、page / layout、cookies、headers、redirect、revalidatePath、auth/session、env、form action、searchParams を追加・変更する場合に使用する。server-only data や secrets の client 漏れ、raw FormData / params の直通、auth / permission / revalidate owner の散逸を防ぐ。
---

# Next.js Boundary Change

この skill は、Next.js App Router の server/client/action/cache/auth 境界を扱う変更で、責務混在と data leak を防ぐための workflow を追加する。
目的は、UI、boundary parsing、auth / permission、use case、cache invalidation、redirect / error state の owner を分けること。

## Hard rules

- server-only data、secrets、Prisma client、private env を Client Component に漏らさない。
- Server Action は薄くし、parse / auth / permission / use case / revalidate の owner を分ける。
- FormData / searchParams / route params は boundary で parse し、domain に raw のまま渡さない。
- 認証・権限の判定はサーバー側の実行入口で確かめる。画面上のボタンの表示だけに依存しない。
- `revalidatePath` / redirect / error state の owner を明示する。
- Client Component は必要な範囲に限定し、server component を安易に client 化しない。
- env は server/client の露出境界を確認する。

## 変更する契約と設計の確認

- 依頼に含まれる認可、URL、フォーム、キャッシュ、リダイレクトの契約変更は、`shared-contract-change` で影響する利用側を確認し、同じ作業で依頼された実装・検証を進める。範囲外の仕様判断が必要なら、その点を示す。
- server/client 境界を保つために大量の prop drilling、wrapper、duplicate state が必要になる場合は boundary design に戻る。
- Client Component 化しないと動かない場合は、何が client state / browser API を必要としているか確認してから続ける。
- test を通すためだけに Next.js API wrapper / mock を production 側へ足しそうな場合は test boundary を見直す。

## 適用するケース

- Server Action、form action、route handler、page、layout を追加・変更する。
- Server Component / Client Component の境界を触る。
- cookies、headers、redirect、notFound、revalidatePath、cache、searchParams、route params を扱う。
- auth/session/current user、permission policy、role-based rendering を触る。
- env、server-only module、client props、serialized data を扱う。
- action state、field errors、toast / message、optimistic UI を扱う。

## 適用しないケース

- pure UI 表示だけで server/client boundary が変わらない変更。
- TypeScript data contract が主対象の作業。この場合は `typescript-contract-design` を使う。
- Prisma repository / transaction / migration が主対象の作業。この場合は `prisma-data-boundary-change` を使う。

## Workflow

### 0. Boundary inventory

- 変更する entrypoint を列挙する: page、Server Action、route handler、Client Component。
- server-only data、client-visible data、external input を分類する。
- auth / permission / parse / use case / revalidate / redirect / render の owner を決める。
- 変える behavior と、意図的に変えない URL / form / UI / cache behavior を分ける。

### 1. Server action / route design

- FormData / params / searchParams の parser owner を決める。
- auth actor と permission policy の確認場所を決める。
- use case は app boundary から呼び、domain / application に Next.js API を漏らさない。
- `revalidatePath`、redirect、error state、field errors の責務を分ける。
- action dependencies は test 可能な形にするが、production hook を増やしすぎない。

### 2. Server / Client component design

- Client Component が必要な理由を明示する: browser event、local state、effect、DOM API。
- Client に渡す props は serialized / minimal / permission checked な shape にする。
- server-only import が client tree に入らないか確認する。
- UI 表示制御と server-side permission enforcement を混同しない。

### 3. Cache / env / redirect design

- cache invalidation owner と対象 path を決める。
- redirect / notFound / error boundary / action state の user-visible contract を確認する。
- env は server-only と client-exposed を分ける。
- cookies / headers の read/write owner を決める。

### 4. Tests

- Server Action はサーバー側で許可・拒否が仕様どおりになり、成功後に対象画面が更新されることを、案件の既存テスト環境で確かめる。
- 実行時の依存を差し替えないと対象の振る舞いを検証できない場合に依存注入を選ぶ。変更に関係する入力エラー、リダイレクト、再検証も確認する。
- Client Component は interaction と rendering contract を分ける。
- page boundary は auth / params / source of truth を必要に応じて固定する。

### 5. Self-review

- raw FormData / params が use case / domain に漏れていないか。
- server-only module が client component に import されていないか。
- auth / permission が UI 側だけになっていないか。
- revalidate / redirect / error state が action と UI に重複していないか。
- test のためだけの production wrapper / hook が増えていないか。

## Final report

次は省略しない。

- 変更した Next.js entrypoint
- server/client boundary
- parse / auth / permission / use case / revalidate / redirect owner
- Client Component が必要だった理由
- client に渡す data shape
- 変更していない URL / form / cache / UI behavior
- 実行した test / command
- 残した boundary risk

## Style constraints

- Server Action を巨大 orchestration にしない。
- Client Component 化を問題解決の default にしない。
- Next.js API を domain / application 層に漏らさない。
- 残る risk は entrypoint / boundary / owner 単位で示す。
