---
name: rust-tauri-app-engineering
description: Rust-first な Tauri / local desktop application の実装・リファクタリングで使う。Rust と TypeScript/frontend の責務境界、Tauri command の request/response 境界、local bridge、adapter thinness、domain logic の owner を決める時に使用する。shared contract、security boundary、TypeScript domain type、test coverage、package split が主目的なら、それぞれ専用 Skill を優先または併用する。
---

# Rust-first Tauri App Engineering

## 目的

Rust-first な desktop / local app を、保守しやすく、型で守られ、レビューしやすい構造に保つ。

目的は ad-hoc な glue code で早くつなぐことではない。core application logic を Rust に置き、TypeScript、UI、connector code が実質的な domain layer にならないようにする。

## この Skill の範囲

この Skill は、Rust-first Tauri app の「どこに責務を置くか」を決めるために使う。

主に見るもの:

* Rust / TypeScript / frontend の owner 境界
* Tauri command の粒度
* cross-boundary request / response の形
* local bridge / connector adapter の薄さ
* domain logic が frontend に漏れていないか

主目的が以下なら、専用 Skill を優先または併用する:

* public contract / schema / serialization の影響調査: `shared-contract-change`
* external input が file / network / process / path に到達する変更: `security-boundary-change`
* TypeScript 側で domain type / DTO / validation を設計する変更: `typescript-contract-design`
* 実装前の構造整理: `preparatory-refactor`
* テスト追加・coverage 補強: `test-coverage-improvement`
* package / folder 境界の read-only 整理: `package-boundary-map`

## 基本手順

1. 対象 repo の `AGENTS.md` を読む。
2. repo 固有の product scope と禁止事項を確認する。
3. Rust の domain types を定義または再利用する。
4. Tauri command は typed request / response の境界として設計する。
5. frontend / connector / extension code は thin adapter に保つ。
6. core Rust logic にテストを置いてから UI behavior を広げる。
7. ユーザーが明示的に依頼していない broad rewrite は避ける。

## 責務境界

Rust が責務を持つ:

* domain types
* schema / serialization
* validation
* domain rules
* application state
* persistence boundary
* capability policy
* connector / local bridge contracts

TypeScript / frontend が持ってよい責務:

* UI rendering
* UI event wiring
* transient presentation state
* Tauri `invoke` wrappers
* browser / OS API adapter calls
* Rust への request 送信と response 表示

TypeScript に domain behavior が必要に見える場合は、実装前に止まり、なぜ Rust 側に置けないのかを説明する。

## Tauri 境界

Tauri は local application boundary として使う。

長期的な domain logic を frontend code だけに置かない。

Tauri commands は小さく保つ。typed request / response structures を Rust に渡す command を優先する。

filesystem、shell、network への広い権限を安易に公開しない。必要な場合は明示的な design と safety boundary を先に整理する。

local bridge のプロトコルは用途に絞る。別々に更新されるプロセス間では、対応する版と互換性の確かめ方を決める。

command は UI convenience API ではなく application boundary として扱う。frontend の都合だけで Rust 内部構造をそのまま公開しない。

## Rust 実装ルール

壊れた状態を作れない型を優先する。required field、mode、kind、permission、version、validated text/path/url などは、raw `String` / `bool` / map のまま domain logic に流さない。

domain state は明示的な structs / enums / newtypes で表す。constructor / parser / validator の owner を決め、外部入力は境界で一度だけ validation して domain type に変換する。

Tauri command やプロセス境界では、安定したフィールド名を持つ `serde` のリクエスト・レスポンス型を使う。保存済みデータを新しい版で読む場合や異なる版同士が通信する場合は、既存の互換方式に従い、形式を識別する必要があるときに `schema_version` を設ける。同時に配布する画面と Rust の通常の呼び出しは、入出力の型と実際の呼び出しで検証する。

`serde_json::Value`、`HashMap<String, _>`、string enum は adapter boundary に限定する。domain logic に入る前に typed data へ変換する。

`#[serde(default)]`、`Default`、fallback value は互換性や domain 意味が明確な場合だけ使う。required data の欠落、未知 version、validation failure を黙って補完しない。

tests 以外では `unwrap()`、`expect()`、`panic!()`、`todo!()`、`unimplemented!()` を使わない。どうしても invariant として扱う場合は、その保証 owner をコメントで明示し、完了報告で例外として報告する。

library crates では typed errors を使う。`anyhow`、string error、broad error wrapper は application boundary / Tauri command boundary に閉じ込める。

error を握りつぶさない。validation、serialization、I/O、permission、version mismatch の失敗は caller が判断できる error として返す。

module / crate は責務で分け、小さく保つ。

pure logic には unit tests を追加する。

変更した command や adapter の入出力と validation failure をテストする。版をまたぐ契約がある場合は旧データや旧クライアントで、互換用の default / fallback の挙動も確かめる。

## Adapter Thinness

adapter は外部 API 差分の吸収と transport に集中させる。

adapter に置いてよいもの:

* platform API の呼び出し
* raw payload の取得
* Rust request 型への最小限の詰め替え
* UI への response 表示
* adapter 固有の error 表示

adapter に置かないもの:

* domain rule
* validation policy
* masking / redaction policy
* persistence format
* permission / capability policy
* Rust と重複する fallback

external input が filesystem、network、process、path、environment に届く場合は、`security-boundary-change` も使う。

## Refactor Stop Rule

実装が既存の外部 tool、CLI、automation、platform API の責務を app 内に再実装し始めた場合は止まる。

複製している責務を報告し、thin adapter、handoff、または既存 integration を使う設計を提案する。統括が方針を決めたら、その判断と許可の範囲で実装を続ける。

## 完了チェック

完了報告前に確認する:

* repo 固有の scope / 禁止事項に収まっている
* TypeScript / frontend が thin adapter に留まっている
* core logic を Rust が所有している
* Tauri command が typed request / response 境界になっている
* Rust を変更した場合は `cargo fmt` を実行した
* 実用的な範囲で `cargo clippy` を実行した
* tests が存在する範囲で `cargo test` を実行した
* frontend を変更した場合は該当 package checks を実行した
* 実行できなかった checks を報告した
