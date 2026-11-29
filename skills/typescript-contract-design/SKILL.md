---
name: typescript-contract-design
description: TypeScript / Next.js で domain type、DTO、zod schema、FormData parser、URL/search params、Result type、Prisma row mapping、view model、nullable / optional / empty string の契約を追加・変更する場合に使用する。any / type assertion 逃げ、DTO と domain 型の混在、external input の raw 通過、discriminated union の未網羅を防ぐ。
---

# TypeScript Contract Design

この skill は、TypeScript で壊れた状態を型・parser・validator・Result contract に閉じ込めるための workflow を追加する。
目的は、`any` や type assertion で型エラーを消すのではなく、external input、DTO、domain type、view model の境界を明確にすること。

## Hard rules

- `any` / `as unknown as` / non-null assertion `!` で型エラーを隠さない。
- external input は zod / parser / normalizer を通す。
- DTO / Prisma row / serialized shape / domain type / view model を混ぜない。
- string alias だけで domain value を表現しない。parser / validator / branded type / literal union を検討する。
- 文字列の上限や切り詰めが仕様にある場合は、上限が表示上の文字（書記素クラスタ）、コードポイント、またはエンコード後のバイト数のどれを指すか明記する。
- nullable / optional / empty string の owner を明示する。
- discriminated union は exhaustive check を持つ。
- fallback / default で不正状態を隠さない。
- caller が分岐する error / reason は free-form string にしない。

## Stop conditions

- public API、DB schema、serialization、URL shape、FormData shape、user-visible behavior を変える必要が出た場合は中断し、`shared-contract-change` として扱う。
- type assertion なしに型が通らない場合は、assertion 追加ではなく contract owner を見直す。
- parser / validator を足すと既存 caller の意味が変わる場合は、この skill だけで押し切らない。
- DTO と domain type の分離に package / folder boundary が必要だと分かった場合は、boundary 調査または refactor に切り出す。

## 適用するケース

- domain type、DTO、request / response type、view model、Result type を追加・変更する。
- zod schema、FormData parser、URL/search params parser、normalizer、validator を触る。
- Prisma row から domain / view model への mapping を追加・変更する。
- string literal union、enum-like kind、status、reason、role、mode を追加・変更する。
- null / undefined / empty string / optional field の扱いを変える。
- server action、repository、component 境界をまたぐ data contract を触る。

## 適用しないケース

- typo、comment-only、純粋な rename。
- private な局所型に field を 1 つ足すだけで invariant が増えない。
- Next.js server/client boundary が主目的の作業。この場合は `nextjs-boundary-change` を使う。
- Prisma schema / transaction / migration が主目的の作業。この場合は `prisma-data-boundary-change` を使う。

## Workflow

### 0. Contract inventory

- 追加・変更する type / schema / parser / mapper / Result を列挙する。
- input source を分類する: FormData、URL params、DB row、env、API response、component props。
- output先を分類する: domain、repository、view model、server action state、client component。
- 変える contract と、意図的に変えない behavior / serialized shape / UI 表示を分ける。

### 1. Type design

- valid state と invalid state を列挙する。
- required / optional / nullable / empty string / derived field を分ける。
- 上限は受け手が数える単位で計測する。表示文字数には結合文字を含む一まとまりを使う。通信量の制限は、本文の UTF-8 バイト数か、JSON 等に変換した後の送信バイト数かを仕様から確認する。
- raw input type、parsed DTO、domain type、view model の owner を決める。
- string literal union / discriminated union / branded type / zod schema のどれで固定するか決める。
- caller が分岐する reason / error は union と exhaustive handling を持たせる。

### 2. Parser / mapper design

- external input は boundary で parse し、raw のまま domain に渡さない。
- Prisma row / DTO / domain / view model の mapping owner を決める。
- `null` と `undefined` と empty string の意味を変換境界で揃える。
- invalid input は silent fallback ではなく Result / typed reason / field errors で返す。
- zod schema を使う場合は、schema が source of truth か parser の補助かを明示する。

### 3. Implementation

- 型エラーを assertion で消さず、type / parser / mapper を直す。
- `as const` / `satisfies` / exhaustive switch を使える場面では検討する。
- component props に domain policy を漏らさない。
- free-form object / string map を増やす場合は owner と validation を明示する。
- generated type を直接 domain contract にしない。

### 4. Tests

- valid / invalid / missing / empty / unknown / null / undefined の境界を固定する。
- 上限の直前・ちょうど・超過を実際の受け手に合わせてテストする。表示文字数の例は `e` と結合アクセントで1文字、UTF-8 本文での `あ` は3バイト。切り詰め後の文字列と実際の送信サイズが契約に合うことを確かめる。
- parser / mapper / Result reason の test を置く。
- discriminated union や reason mapping は exhaustive に近い検証を置く。
- type-only の不変性が重要なら `satisfies` や compile-time helper を検討する。

### 5. Self-review

- `any`、`as unknown as`、non-null assertion で逃げていないか。
- raw FormData / searchParams / DB row が domain に直通していないか。
- 切り詰めや長さ検証で使う単位が利用側と一致し、途中でサロゲートペアや、表示仕様がひとまとまりとしている文字を壊していないか。
- DTO / Prisma row / domain type / view model が混ざっていないか。
- nullable / optional / empty string の意味が caller に漏れていないか。
- Result reason / discriminated union の未処理分岐がないか。

## Final report

次は省略しない。

- 追加・変更した contract / type
- input source と output先
- parser / validator / mapper owner
- DTO / Prisma row / domain type / view model の分離
- null / undefined / empty string の扱い
- exported type / function と理由
- assertion を避けた箇所、または必要だった assertion と理由
- 実行した test / command
- 残した contract risk

## Style constraints

- TypeScript の型を documentation ではなく contract として扱う。
- external input を「たぶんこの形」として信頼しない。
- convenience 型や `Record<string, unknown>` に domain policy を逃がさない。
- 残る risk は type / parser / mapper / caller 単位で示す。
