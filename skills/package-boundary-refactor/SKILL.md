---
name: package-boundary-refactor
description: 責務と依存関係を調べて方針が決まった Go パッケージの分割・移動を、実施するよう依頼されたときに使う。移動前後の挙動と既存の呼び出し元との互換性を検証する。
---

# Package Boundary Refactor

この skill は、`package-boundary-map` の結果を受けて Go package / folder boundary を実際に分割・移動するための workflow を追加する。
目的は package split 自体ではなく、owner、public API、依存方向、test boundary を挙動変更なしで固定すること。
`package-boundary-map` または同等の owner 調査で split / move が必要と判断済みなら、影響範囲が広いことだけを理由に実装を見送らない。挙動不変、最小 public API、自然な依存方向、検証可能性を満たす範囲で、必要な production / test / fixture / docs/generated 参照の追従までやり切る。

## Hard rules

- 挙動変更禁止。
- 新機能追加禁止。
- 移動前からある不具合は、根拠と影響を報告する。
- unrelated cleanup 禁止。
- package split と仕様修正を混ぜない。
- export を増やして解決しない。必要な export は理由を書く。
- split / move が必要と判断済みの場合、file 数や import 更新が多いことだけを理由に中止しない。
- 公開済みの import パスやシンボルを使う利用側がある場合は、互換窓口と削除できる条件を明記する。
- 既存 public API / config / serialization / user-visible behavior を変える必要が出た場合は中断し、`shared-contract-change` として扱う。
- import cycle 回避だけの薄い wrapper / interface を増やさない。
- `utils` / `helpers` / `common` に domain policy を逃がさない。
- 既存 tests を弱めない。

## Stop conditions

- import cycle を避けるために export / interface / wrapper が増えそうな場合は、実装を続けず boundary design に戻る。
- 必要な export が増えすぎ、package split よりも public contract が広がる場合は、実装を続けず file split / owner relocation / design 見直しに戻る。
- 挙動差やテスト失敗を見つけたら、移動前後に同じ入力を通す。移動が生んだ回帰は今回の変更で直し、旧入口も含めて再検証する。以前からの失敗は根拠と影響を報告する。
- 既存 public API / config / serialization / user-visible behavior を変える必要が出た場合は中断し、`shared-contract-change` として扱う。

## 適用するケース

- `package-boundary-map` の owner map で package split / move が必要と判断された。
- `preparatory-refactor` / `post-implementation-refactor` の owner graph で、file split だけでは private symbol 共有や wrong dependency direction を止められないと分かった。
- 同一 package 内の private symbol 共有により、file split だけでは contract owner を守れない。
- 1 package に複数 owner が混在し、新規責務追加前に package boundary を固定する必要がある。
- public surface を小さく保ったまま、domain logic / builder / parser / runtime / resolver などの owner を分けたい。
- production boundary と test boundary がズレており、package move と同時に tests / fixtures / helpers の置き場も揃える必要がある。

## 適用しないケース

- focused な file split、rename、comment-only change。
- 新機能追加、仕様変更、bug fix が主目的の作業。
- public contract、config、state、API、user-visible behavior の変更が必要な作業。この場合は `shared-contract-change` を優先する。
- package 境界の現状調査が主目的の作業。この場合は `package-boundary-map` を使う。
- 実装前の広い構造整理で、package split が確定していない作業。この場合は `preparatory-refactor` を使う。
- test helper / fixture 境界だけを整理する作業。この場合は `test-boundary-refactor` を使う。

## Workflow

### 0. Preconditions

- `package-boundary-map` の owner map または同等の調査結果を確認する。
- split 対象、残す対象、変えない contract を明示する。
- file split では不十分な理由を説明する。
- 既存 public API / config / serialization / output / error message / state behavior を変えない前提を確認する。
- public contract 変更が必要だと分かった場合は、この skill で実装を続けない。
- 実装に進む前に、見送り条件を先に書く。見送り理由にできるのは public contract 変更、export explosion、import cycle design failure、owner map 不足、検証不能、または別 Skill 主目的だけ。影響範囲が広いこと自体は見送り理由にしない。

### 0.5 Execution bias

この skill は boundary 実装用であり、再調査だけで終わらせない。

- owner map が split / move 必要と示しているなら、挙動不変で実行できる最小の boundary slice を実装する。
- 1 回で全 package を理想化しなくてよいが、選んだ slice は production、tests、fixtures、helpers、docs/generated 参照まで閉じる。
- 大きい移動は、既存の利用側が動作し、移動前後の挙動を確認できる単位に分ける。
- 「import 修正が多い」「test 移動が面倒」「file 数が増える」は中止理由にしない。
- 利用側の仕様を変える必要が判明したら、その影響を示す。移動で生んだ回帰は、既存契約を回復してこの作業で閉じる。

### 1. Boundary design

- 新 package の owner を 1 文で定義する。
- 親 package / 子 package の依存方向を決める。
- export する型・関数を列挙し、それぞれ package 外から必要な理由を書く。
- private に留める型・関数を列挙する。
- constructor / builder / parser を通すべき contract を決める。
- DTO、config、runtime state、internal domain 型を混ぜない。
- tests / fixtures / helpers の移動範囲を決める。
- import cycle リスクと、cycle を避けるための自然な依存方向を確認する。
- split を段階化する場合は、今回閉じる slice と残す slice を分ける。今回 slice の owner / dependency / test boundary は曖昧なまま残さない。
- call direction を逆にするためだけの interface / wrapper を置かない。必要なら package 境界設計に戻る。

### 2. Move execution

- production files を移動する。
- package 名を変更する。
- import を修正する。
- private fields / constructors / getters を調整する。
- 必要最小限の exported API にする。
- domain policy を call site、utility package、薄い adapter に漏らさない。
- リポジトリ内の呼び出し元を新しい場所へ移す。外部利用がある、または移行済みと確認できない旧 API は、互換窓口を保ち、利用側が移行して削除できる条件を記録する。
- 同じ owner の tests / fixtures / helpers も移動または分割する。production だけ動かして test boundary を旧 package に残さない。
- docs、generated code、scripts、config、CLI wiring に package path / owner 名 / helper 名の参照がある場合は追従する。
- `rg` で旧 package path / 旧 owner 名 / 移動前 helper 名の残存を確認する。

### 3. Test boundary

- package 内 unit test と package 外 black-box test のどちらで固定するか決める。
- public API contract は可能なら external test package から確認する。
- package 内部の pure logic は必要に応じて internal test で固定する。
- fixtures / helpers は production owner に対応する test owner に置く。
- 移動に伴って巨大 test file に雑に追記しない。
- 既存 tests を削る場合は、同じ contract が別 test で固定されている根拠を確認する。
- test helper / fixture の移動が大きい場合でも、production boundary と test boundary を揃える。test boundary 整理が主作業になったら `test-boundary-refactor` を併用する。

### 4. Verification

- `go list ./...` で import cycle がないことを確認する。
- 影響 package の focused test を実行する。
- `go test ./...` を実行する。
- 可能なら `make ci-check` を実行する。
- import path / package move が広い場合は `go test ./...` を省略しない。実行できない場合は理由と、少なくとも `go list ./...` と affected package tests の結果を報告する。
- 既存挙動が変わっていないことを、tests または差分レビューで確認する。
- 検証を省略した場合は理由と残る risk を明記する。

### 5. Self-review

完了報告前に実際の diff を確認する。

- package split が owner、依存方向、test boundary を以前より明確にしているか。
- export が必要最小限か。
- 移動元 package に thin wrapper、compat alias、re-export、utility bucket が残っていないか。残す場合は具体的な caller と削除条件を説明できるか。
- constructor / builder / parser を通さず壊れた状態を作れる API が増えていないか。
- import cycle 回避だけの薄い wrapper / interface を増やしていないか。
- public contract、config、serialization、output、error message、state behavior を変えていないか。
- unrelated cleanup や仕様修正が混ざっていないか。
- `utils` / `helpers` / `common` に domain policy を逃がしていないか。

## Final report

次は省略しない。

- split / move した package
- 新 owner
- file split では不十分だった理由
- 実装した boundary slice と、残した slice がある場合の理由
- exported API と、それぞれ export が必要だった理由
- private に閉じた型・関数・contract
- 移動した tests / fixtures / helpers と test boundary
- 旧 package path / wrapper / alias / generated/docs/config 参照の確認結果
- constructor / builder / parser 経由に固定した invariant
- 変更していない behavior / contract
- 実行した test / command
- 残した boundary risk

## Style constraints

- package split を目的化しない。owner、依存方向、test boundary が明確になる場合だけ実行する。
- package を切るためだけに export を増やさない。
- import cycle の症状だけを wrapper で隠さない。
- boundary map で必要と判断済みの split / move を、影響範囲が広いという理由だけで先送りしない。
- 「あとで callers を直す」「あとで wrapper を消す」で完了扱いしない。残すなら caller / symbol / 削除条件を具体化する。
- 「あとで整理」ではなく、残る risk は package / file / symbol 単位で示す。
