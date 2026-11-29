---
name: dead-code-cleanup
description: dead code、未使用 helper/interface/wrapper、古い compatibility layer、到達不能分岐、不要になった migration/fixture/generated adapter、呼ばれていない public-ish API を削除または整理する時に使用する。削除前に callers、tests、docs、generated code、config/CLI wiring、reflection/dynamic lookup、build tags、external/public surface を確認する必要がある場合に使う。単純な typo や comment-only 変更には使わない。
---

# Dead Code Cleanup

この skill は、不要コードを安全に削除するための workflow を追加する。
目的は、`rg` で見つからないから消すことではなく、隠れた caller、dynamic usage、generated references、互換契約を確認したうえで、削除してよい根拠を残すこと。

## 目的

- dead code や古い互換層を残して source of truth を増やさない。
- 未使用 helper / interface / wrapper を削除し、責務の owner を曖昧にしない。
- 削除による hidden caller、docs、tests、generated code、config / CLI wiring の破壊を避ける。
- public-ish API や persisted / serialized contract を誤って削除しない。

## 適用するケース

- unused function / type / interface / helper / wrapper を削除する。
- 古い compatibility layer、migration、fallback、feature flag path を消す。
- 到達不能分岐、古い error path、古い provider / adapter path を消す。
- generated adapter、registry entry、docs、fixtures、snapshots の不要化を確認する。
- package split や preparatory refactor の後に残った薄い wrapper を消す。
- code review や lint で未使用・不要と疑われるコードを整理する。

## 適用しないケース

- typo、comment-only、test name の軽微な修正。
- 削除対象が focused な private local variable だけで、影響範囲が明白。
- behavior change や contract change が主目的の場合。この場合は `shared-contract-change` を優先または併用する。
- test helper / fixture 構造の整理が主目的の場合。この場合は `test-boundary-refactor` を優先または併用する。
- package boundary 整理が主目的の場合。この場合は `package-boundary-map` または `preparatory-refactor` を優先または併用する。

## Workflow

### 0. 削除対象を分類する

- 削除対象を列挙する。
- private implementation detail か、public-ish surface かを分ける。
- pure cleanup か、behavior / contract change を伴うかを判断する。
- shared contract に触れる場合は `shared-contract-change` も使う。

### 1. 参照と利用経路を確認する

削除前に必要な範囲で確認する。

- direct callers / references
- tests / fixtures / snapshots / golden files
- docs / README / examples / generated docs
- generated code / registries / metadata / schema
- config keys / env vars / CLI flags / command wiring
- reflection / dynamic lookup / string-based dispatch
- build tags / platform-specific files / plugin boundaries
- external/public API、serialization、persisted state、migration path

単純な text search だけで十分か、型情報、compiler、test、runtime wiring も必要か判断する。

### 2. 残すべき互換性を確認する

- 既存ユーザーの config / state / serialized data が参照する可能性はないか。
- public API、CLI output、error message、schema、wire format として露出していないか。
- 古い migration / fallback がまだ backward compatibility を担っていないか。
- deprecated だが削除時期が明示されていないものではないか。

公開した呼び出し方や旧データを支える処理は、利用側の移行完了を確認できるまで保持する。必要なら非推奨化と移行条件を記録する。

### 3. 削除方針を決める

必要なものだけ選ぶ。

- direct delete: 参照も互換契約もない private code を削除する。
- collapse wrapper: 呼び出し元の移行を確認できた wrapper を取り除き、残る利用側を担当 API に寄せる。
- remove branch: 到達不能を確認できた分岐、または互換性の役割を終えた fallback を消す。
- remove registry/config entry: wiring と docs / generated outputs を合わせて削除する。
- 既存の fallback をエラーに変える必要がある場合は、公開された挙動への影響を示し、その仕様変更が依頼されているときに扱う。
- keep with reason: 削除しない根拠を残す。

### 4. 実装する

- 削除と本命の挙動変更を混ぜすぎない。
- 古い compatibility helper を消す場合は、対応する tests / docs / generated code も更新する。
- 公開済みの互換 wrapper は、リポジトリ外の利用とサポート対象も含めて移行完了を確認できた段階で外す。確認できない場合は利用者と保持条件を記す。
- 削除によって package API が縮む場合は、exported symbol / docs / examples も確認する。

### 5. 実装後セルフレビュー

完了報告の前に、実際の diff を見て確認する。

- 削除対象の参照漏れがないか。
- docs / tests / generated / registry / config / CLI wiring が古い名前や path を参照していないか。
- public-ish API や persisted / serialized contract を誤って壊していないか。
- 残る互換 wrapper について、利用する経路と削除できる条件を説明できるか。
- 削除しなかったコードがある場合、その理由が具体的か。

### 6. 検証する

- まず focused build / tests / lint を実行する。
- exported API、generated registry、CLI wiring、build tags、platform-specific code に触れた場合は broader verification を行う。
- 検証を省略した場合は理由を明記する。

## 報告時に含める内容

必要に応じて簡潔に含める。

- dead-code cleanup と判断した理由
- 削除対象と分類
- 確認した reference / dynamic usage / compatibility surface
- 削除または残した判断
- 実行した verification
- 残る cleanup 候補がある場合は file / function / symbol 単位で具体的に示す

## Style constraints

- `rg` で出ないだけで削除可能と断定しない。
- 削除を名目に、今回の目的と無関係な大規模 refactor を混ぜない。
- 削除できないものを曖昧に残さない。残す場合は理由を具体化する。
- 古い互換層を消す時は、migration / persisted state / external contract を必ず疑う。
