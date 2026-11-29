---
name: go-contract-design
description: Go の公開型、入力パーサー、列挙値、エラーの契約を設計・変更するときに使う。ゼロ値と既存の呼び出し方を含めて、どの値を受け付け、どの入口で不正値を検出するかを決める。
---

# Go Contract Design

Go の型で表せる制約と、実行時に確認する制約を決める。公開した具体型は、フィールドを非公開にしてもパッケージ外からゼロ値を作れる。

## Hard rules

- exported mutable fields を安易に増やさない。
- 有効な値を組み立てる入口と、不正値を検出する箇所を決める。コンストラクターやパーサーを用意した場合も、公開型のゼロ値の挙動を明記する。
- string kind / int enum は parser / validator / exhaustive tests を持つ。
- ゼロ値をそのまま使える契約にするか、受け取る境界でエラーにするかを決める。
- DTO / serialized shape / config shape / internal domain type を混ぜない。
- validation owner を caller に散らさない。
- fallback / default で不正状態を隠さない。
- caller が分岐する error は文字列比較にしない。
- user-visible message と internal error kind を混ぜない。

## Stop conditions

- public API、config schema、serialization、persisted state、user-visible behavior を変える必要が出た場合は中断し、`shared-contract-change` として扱う。
- constructor / parser を通すと既存 caller の意味が変わる場合は、この skill だけで押し切らない。
- invariant を守るために package boundary が必要だと分かった場合は、`package-boundary-map` または `package-boundary-refactor` に切り出す。
- error handling の変更が retry / fallback / provider behavior に波及する場合は、impact map を作るまで実装を続けない。

## 適用するケース

- domain struct、request / option struct、runtime state、registry entry、provider / tool / review contract を追加・変更する。
- enum-like な `string` / `int` kind、mode、status、reason、source を追加・変更する。
- constructor、parser、builder、validator、normalizer の owner を決める。
- zero value が有効か不明な型を扱う。
- DTO / config / serialized form と internal domain 型が混ざっている。
- validation、default、fallback、unknown value handling が caller 側に散っている。
- package boundary をまたぐ error contract を追加・変更する。

## 適用しないケース

- typo、comment-only、純粋な rename。
- private な局所 struct に field を 1 つ足すだけで invariant が増えない。
- package split / move が主目的の作業。この場合は `package-boundary-refactor` を使う。
- shared contract change の preflight が主目的の作業。この場合は `shared-contract-change` を使う。

## Workflow

### 0. Contract scope

- 追加・変更する型、kind、constructor、parser、validator、error を列挙する。
- 変える contract と、意図的に変えない behavior / serialization / output を分ける。
- caller が現在どの invariant を暗黙に知っているか確認する。
- DTO、config shape、serialized shape、internal domain type のどれかを分類する。

### 1. Invariant design

- valid state と invalid state を列挙する。
- zero value が valid か invalid か決める。
- required field、optional field、derived field、normalized field を分ける。
- fallback / default / unknown value の owner を決める。
- caller が直接組み立てるべきか、constructor / parser / builder を通すべきか決める。
- 既存の壊れた状態を互換的に受ける必要がある場合は、migration / compatibility path を分ける。

### 2. API design

- exported type / function / method / field を列挙し、export 理由を書く。
- private に閉じる fields / helpers / validation logic を列挙する。
- setter より constructor / option / builder / parser を優先する。
- `string` / `int` kind は typed alias、const、parser、validator、`String` 表示の owner を決める。
- caller が分岐する error は sentinel / typed error / `errors.Is` / `errors.As` のどれで扱うか決める。
- user-visible message は internal kind と分ける。

### 3. Implementation

- invariant が型や constructor / parser に残る場所へ実装する。
- validation を caller ごとの `if` に散らさない。
- invalid value を silent fallback、empty string、false、nil で隠さない。
- `fmt.Errorf("%w")` で原因 error を失わない。
- package 外から壊れた状態を作れる exported mutable field を増やさない。
- DTO と domain 型の変換 owner を明確にする。

### 4. Tests

- valid / invalid / unknown / zero value / default / fallback の境界を固定する。
- string kind / enum-like type は parse / validate / exhaustive tests を置く。
- パッケージ外の呼び出し元と同じ形で `var v pkg.T` を公開 API に渡し、ゼロ値が仕様どおり動作するか、入口で意図したエラーになることを確認する。
- caller が分岐する error は `errors.Is` / `errors.As` で確認する。
- serialization / config / user-visible output を変えない場合は、その不変性を可能な範囲で固定する。

### 5. Self-review

- caller に validation owner が漏れていないか。
- exported field / setter で invariant が壊せないか。
- zero value の扱いが曖昧に残っていないか。
- DTO / serialized shape / internal domain type が混ざっていないか。
- fallback / default が不正状態を隠していないか。
- string comparison や error message comparison が caller contract になっていないか。

## Final report

次は省略しない。

- 設計した contract / type
- valid / invalid state
- zero value の扱い
- exported API と、それぞれ export が必要だった理由
- private に閉じた field / helper / validation
- constructor / parser / builder で固定した invariant
- DTO / serialized shape / domain type の分離
- error contract
- 実行した test / command
- 残した contract risk

## Style constraints

- Go の都合を理由に壊れた状態を作れる API を広げない。
- domain policy を `utils` / `helpers` / `common` に逃がさない。
- exhaustive な列挙が必要な contract を free-form string のまま広げない。
- 「あとで validation」ではなく、残すなら caller / type / function 単位で risk を示す。
