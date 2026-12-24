---
name: security-boundary-change
description: external input が file / network / process / provider / MCP / environment / path / cwd / repo root / HTTP client / subprocess / prompt / log / UI preview / handoff output 境界に到達する実装を追加・変更する場合に使用する。URL fetch、web search result、doc fetch、file read/write、path resolution、provider request、tool execution、secret redaction で validation owner、SSRF、path traversal、timeout、size limit、拒否ケース test を明確にする。
---

# Security Boundary Change

この skill は、外部入力が I/O、network、process、provider、filesystem、prompt、log、UI preview、handoff output 境界へ届く変更で、危険な直通 path を作らないための workflow を追加する。
目的は、validation owner を caller に散らさず、拒否すべき入力を境界 owner が一貫して拒否すること。

## Hard rules

- external input を直接 I/O に渡さない。
- security validation owner を caller に散らさない。
- 外部入力で接続先を選べる URL 取得では、許可する scheme、ホストと解決後のアドレスを確認し、内部宛先（loopback、private、link-local、メタデータ用アドレス等）を拒否する。リダイレクト先にも同じ条件を適用する。
- 利用者が接続設定で明示したローカルサービスは、登録した宛先と用途だけを許可する。リクエスト本文などの外部入力で接続先を差し替えられないようにする。
- file path は repo root / cwd owner の path validation を通す。
- HTTP は timeout / response size limit / content-type handling を持つ。
- subprocess は argv 分離を優先し、shell 文字列連結を避ける。
- secrets / env / provider request payload を log に漏らさない。
- prompt / log / UI preview / handoff JSON に出る external input は、出力 owner の手前で redaction / sanitization owner を通す。
- redaction / masking を prompt、UI、adapter、caller ごとの場当たり処理に散らさない。
- final output response / preview / handoff / prompt の serializer は raw DTO を直接受け取らない。raw 型、normalized domain 型、sanitized output 型を分け、最終表示・外部出力では sanitized 型または validate 済み constrained value だけを serialize する。
- tests は許可ケースだけでなく拒否ケースを含める。

## Stop conditions

- security boundary の owner が決まらない場合は実装を続けない。
- allowlist / denylist / validation を caller ごとに重複させる必要が出た場合は boundary design に戻る。
- URL / path / subprocess / provider request の validation が既存 behavior を変える場合は `shared-contract-change` として扱う。
- 既存の失敗に見えても安全に再現できる同じ入力で旧版と比べる。今回の回帰と修正を依頼された既存問題は原因から直して再検証する。範囲外の問題や未確認の差は根拠と影響を親に返す。停止条件を守り、許可内の作業は続ける。
- 安全確認できない外部 fetch / file access / process execution を追加しない。

## 適用するケース

- URL fetch、web search result、doc fetch、remote content retrieval を追加・変更する。
- user input / model output / config / file content が file read/write、path resolution、cwd、repo root に届く。
- subprocess、shell command、tool execution、MCP tool、provider request を追加・変更する。
- HTTP client、redirect、DNS resolution、proxy、timeout、response body handling を触る。
- env vars、secrets、credentials、tokens、headers、logs を扱う。
- external input を normalizer / validator / allowlist / denylist に通す場所を決める。
- prompt、log、UI preview、handoff JSON、telemetry、error message へ user/page/provider-originated text を出力する。
- URL query / fragment、headers、selected text、form input、metadata、tool/provider response に含まれる secret redaction / masking を追加・変更する。

## 適用しないケース

- hardcoded trusted constant のみを読む局所処理。
- user / external input が境界に到達しない pure logic。
- security ではなく package split が主目的の作業。この場合は `package-boundary-refactor` を使う。
- shared contract change の preflight が主目的の作業。この場合は `shared-contract-change` を使う。

## Workflow

### 0. Boundary inventory

- external input の source を列挙する。
- 到達する sink を列挙する: file、network、process、provider、MCP、env、log、prompt、UI preview、handoff JSON、telemetry、error message。
- trust boundary と validation owner を決める。
- 許可する入力、拒否する入力、unknown の扱いを分ける。
- 変えない user-visible behavior / error message / config を明示する。
- sanitized / redacted 済み data と raw data の型・関数・module 境界を明示する。

### 1. URL / network design

- 許可 scheme を決める。
- 宛先を決める値が接続設定と外部入力のどちらに由来するかをたどる。外部 URL の取得と設定済みローカルサービスの呼び出しは、それぞれの境界で検証する。
- IPv4・IPv6 の両方で宛先ポリシーを適用し、名前解決後や転送後も許可された範囲に収まることを確認する。
- redirect policy、timeout、max response size、content-type handling、decompression、retry を決める。
- HTTP client の default timeout なし利用を避ける。

### 2. File / path design

- cwd、workspace root、repo root、allowed root の owner を決める。
- path normalization、symlink、relative path、absolute path、parent traversal の扱いを決める。
- read / write / overwrite / create / delete の許可範囲を分ける。
- temp file、permission、partial write、cleanup の扱いを確認する。

### 3. Process / provider / env design

- subprocess は shell を使う必要があるか確認し、可能なら argv 配列で実行する。
- model output / user input を command、arg、env、cwd に入れる場合は validation を通す。
- provider request payload、headers、tokens、secrets の log / error / telemetry への流出を防ぐ。
- MCP / tool result を trusted data として扱わない。

### 3.5 Output / redaction design

- 原文の保存が許可され、原文一致が必要なローカル照合用データには表示用の加工を加えない。保存・送信の権限は広げず、外部出力やログには各出力先の許可条件とマスキング規則を適用する。
- prompt / log / UI preview / handoff JSON に出るすべての external input field を列挙する。
- output sink の実装と serializer から、実際に出力される string field を inventory する。domain model 側の想定 list だけで完了扱いしない。
- 各 emitted field を `raw external` / `sanitized` / `validated-constrained` / `generated` / `not emitted` に分類する。分類できない raw string が final sink に残る場合は修正を完了扱いしない。
- redaction / sanitization owner を 1 つ決める。caller ごとの出力直前 masking を source of truth にしない。
- metadata と見える field も raw capture / external input 由来なら trusted 扱いしない。screenshot metadata、browser metadata、provider metadata などの string は sanitize するか、enum / timestamp / number として validate して constrained value にする。
- URL は query / fragment の secret-bearing key を検査し、可能なら origin / path を残して secret value だけを redact する。
- URL redaction は key 名だけでなく decoded value、encoded nested URL、fragment value も確認する。
- selected text、input values、labels、metadata、provider/tool output など sibling fields も同じ sanitized path を通るか確認する。
- redaction 済み data だけを prompt / handoff generator が受け取る設計にできる場合は、raw 型と sanitized 型の分離を検討する。

### 4. Implementation

- validation を sink 直前の owner に置く。
- caller ごとの ad hoc validation を増やさない。
- deny reason / error kind を caller が扱える形にする。
- timeout、size limit、cleanup、close を実装する。
- unsafe fallback で検証失敗を通さない。
- output redaction は prompt / UI / adapter に重複実装せず、sanitization owner に置く。

### 5. Tests

- 許可ケースと拒否ケースを両方置く。
- ローカルのテスト用応答を使い、外部 URL 取得が内部宛先を拒否すること、設定済みサービスは指定の宛先・用途だけ使えることを確認する。両方について転送先・タイムアウト・応答サイズも該当範囲で検証する。
- path は traversal、absolute path、symlink、root 外、write 禁止範囲を必要に応じて固定する。
- process は shell injection 的な入力、env leak、cwd validation を必要に応じて固定する。
- provider / log は secret redaction と unsafe payload rejection を確認する。
- prompt / handoff / UI preview / log は raw secret value が最終出力に含まれない negative case を置く。
- final output sink test は実際の response / preview / handoff / prompt JSON を文字列化して、raw secret が含まれないことを確認する。sanitizer unit test だけで完了扱いしない。
- 新しい metadata field を output に出す場合は、secret-like value を入れた rejection / sanitize / drop case を置く。
- secret redaction を追加した場合は、redaction owner の unit test と、最終 output sink 経由の leak test の両方を置く。
- URL redaction の tests が secret-named key だけの場合は coverage gap として扱う。benign key + secret-like value と encoded / nested URL value を含める。

### 6. Self-review

- external input が validation owner を通らず sink に届く path がないか。
- validation が caller に散っていないか。
- timeout / size limit / cleanup / close が漏れていないか。
- redirect、DNS resolved IP、symlink、cwd の反対側 path が抜けていないか。
- error や log に secrets / request payload が漏れていないか。
- prompt、UI preview、handoff JSON、telemetry、error message に raw secret value が漏れていないか。
- selected text を mask したなら URL、title、labels、inputs、metadata など同じ context の sibling fields も確認したか。
- tests が拒否ケースを固定しているか。

## Final report

次は省略しない。

- external input source
- protected sink
- validation owner
- output / redaction owner
- 許可した入力 / 拒否した入力
- URL / path / process / provider 境界で追加した guard
- timeout / size limit / cleanup / redaction
- 追加・更新した拒否ケース test
- 変更していない behavior / contract
- 実行した test / command
- 残した security risk

## Style constraints

- 「今は trusted」と決め打ちして validation を省略しない。
- external input を `utils` / `helpers` の曖昧 validation に逃がさない。
- security check を caller の注意力に依存させない。
- 残る risk は sink / path / input source 単位で具体的に示す。
