---
name: strict-diff-review
description: 現在の差分を読み取り専用でレビューする。指定されたパス内の staged・unstaged・新規ファイルを調べ、差分が生んだ不具合と検証できた範囲を報告する。パス指定がなければ作業ツリー全体を扱う。
---

# Strict Diff Review

この skill は、実装後の `current changes` を独立 reviewer として read-only でレビューするための workflow。

レビュー依頼は所見の報告までとする。ユーザーが指摘の修正を明示したらレビューを終え、同じチャットで指定された箇所の修正と検証に進む。
目的は、公式 review command / PR review / commit 前に、現在の差分から見える correctness / regression / contract risk を見つけること。

## Invocation contract

ユーザーが次のような依頼をしたら、この skill を使う。

```text
strict-diff-review を使って current changes をレビューしてください。

レビューは読み取り専用でお願いします。
staged / unstaged / untracked をすべて scope に含めてください。
影響範囲を広げ、必要なら focused test / build / lint / rg による独自検証を行ってください。
疑いだけのものは finding にせず、unverified / verification needed に落としてください。
出力は final findings のみ。scratch notes は出さないでください。
```

この依頼では、ユーザーが明示的に別指定しない限り、`current changes` 全体を対象にする。

## Core stance

- レビュー中はファイルを編集しない。指摘には根拠と修正の方向性を添える。
- 実装者の説明、完了報告、自己申告、テスト通過報告を信用しない。
- `git status` / `git diff` / untracked files / changed files / rule files / 関連コードを source of truth にする。
- 好み、命名、軽微な style、美化だけの設計論は出さない。
- 疑いだけのものを actionable finding にしない。
- 検証できない疑いは `unverified / verification needed` に落とす。
- 確認した要件・既存契約と、指摘が成立する操作・影響・根拠を分けて示す。契約違反は親の採否にかかわらず報告し、未確認の疑いと追加保証の提案は区別する。
- 同じ原因の指摘は対象範囲内でまとめる。
- top 3 findings で探索を打ち切らない。
- internal scratch notes や途中思考を出さない。final output だけ出す。

## Scope

依頼でパスや差分の種類を指定されたら、その範囲をレビューする。パス指定がなければリポジトリ全体を対象にする。対象外の未追跡ファイルは開かず、分類や完了判定にも含めない。対象外で参照するのは、指摘の根拠を確かめるために必要な直接の呼び出し元に限る。

指定範囲で確認するもの

- staged changes
- unstaged changes
- untracked files
- deleted files
- renamed/moved files
- changed tests
- docs / generated / config / examples
- 変更に関係する開発ルール、ビルド定義、パッケージ設定

結論には対象パスと調べた差分の種類を添える。対象内に未確認箇所がある場合は、それが結論に与える影響を書く。

## Required inventory

リポジトリのルートから、対象パスを各コマンドに渡す。以下は3種類の差分を含む PowerShell の例。依頼がステージ済みの変更だけなら `diff --cached` の行を使う。`src/orders` を依頼されたパスに置き換え、複数なら配列に並べる。全体レビューには `@('.')` を使う。

```powershell
$reviewPaths = @('src/orders')
git --literal-pathspecs status --short --untracked-files=all -- @reviewPaths
git --literal-pathspecs diff --find-renames -- @reviewPaths
git --literal-pathspecs diff --cached --find-renames -- @reviewPaths
git --literal-pathspecs ls-files --others --exclude-standard -- @reviewPaths
```

`git diff` に本文が出ない新規ファイルは、列挙した対象内のパスから読む。

確認すること:

- staged / unstaged / untracked の有無
- production / test / docs / generated / config の split
- 新規 file
- 削除 file
- rename / move
- test-only change
- production-only change
- docs/config/generated drift
- 大きい diff
- 削除された test の replacement
- 触るべきなのに触っていない sibling file

コマンドを実行できない場合は、実行できない理由と review limitation を出力に書く。

## Impact closure

対象内の変更が影響する契約について、該当する経路を確かめる。

- owner / source of truth
- direct callers / references
- sibling paths
- manual vs auto/background
- warning/display vs actual execution
- success vs error/retry/recovery
- write vs read/load/migration
- tests / fixtures / helpers
- docs / generated / config

`impact checked` はファイル名の列挙だけでは不十分。
どの contract を閉じたかを書く。

次の場合は impact を closed 扱いにしない。

- changed public-ish type / field / config key / serialized format / request shape の references を探していない。
- write path を直したが read/load/replay path を見ていない。
- warning/display path を直したが actual execution path を見ていない。
- auto path を直したが manual path を見ていない。
- test helper を変えたが利用 tests の意味が変わっていないか見ていない。
- docs/generated/config を触ったが source of truth と生成コマンドを確認していない。

## Change-type specific gates

変更種別に応じて、通常の impact closure だけでなく専用 gate を必ず適用する。

### Validator / schema / contract change gate

次のいずれかに該当する diff では、必ず `Contract coverage audit` を実施する。

- validator を変更した
- schema / report / JSON contract を変更した
- enum / status / verdict / severity / kind を追加・変更した
- path / ID / reference validation を変更した
- policy / sandbox / command allowlist / blocklist を変更した
- secret masking / redaction / sanitization を変更した
- prompt / log / UI preview / handoff JSON に external input を出力する path を変更した
- config / serialized format / persisted data / migration を変更した
- public-ish type / field / exported function の契約を変更した
- tests を大きく再編し、旧テストを削除または分割した

`go test` 通過だけで contract coverage を closed 扱いにしない。

### Contract coverage audit

validator / schema / contract 系の変更では、要求項目を 1 つずつ列挙し、実装とテストに対応づける。

出力には最低限この表を含める。

```text
Contract coverage audit:
- requirement:
  implemented: yes / no / partial
  implementation evidence:
  tests:
  negative cases:
  edge cases:
  sibling/recursive coverage:
  gaps:
  blocker finding needed: yes / no
```

確認すること:

- ユーザー要求、issue、直前の設計メモ、diff から要求項目を抽出したか。
- 各 requirement に対応する implementation path があるか。
- 各 requirement に対応する positive / negative test があるか。
- zero value / nil / empty / unknown / duplicate / out-of-range / canonicalization などの edge case があるか。
- recursive / nested container / sibling path が漏れていないか。
- 旧テスト削除や分割で coverage loss がないか。
- helper 化により、テストが production logic の写経になっていないか。
- `omitempty` / nil pointer / zero value の JSON contract を壊していないか。
- error message の exactness に過剰依存していないか。
- unknown enum / invalid status / unsupported kind を valid 扱いしていないか。

要求と実装の食い違いや、差分で失われた検証に具体的な影響があれば、根拠とともに指摘する。必要な検証が実行できず対象内の重要な挙動を判定できないときは、未確認の内容を示す。テストケースが存在しないことだけで不具合とは判定しない。

### Policy / sandbox / command validation gate

sandbox / command policy / allowlist / blocklist を変更した場合は、以下を確認する。

- attached form と detached form
- single dash と double dash
- `--flag=value` と `--flag value`
- path value flag
- non-path value flag
- unknown flag
- sibling command
- allowed case が壊れていないこと
- blocked case が実行されないこと
- mutation detection / cleanup / env hardening への影響

出力には最低限この表を含める。

```text
Policy matrix:
- command / input:
  expected: allowed / blocked
  implementation evidence:
  test evidence:
  sibling variants checked:
  gaps:
  blocker finding needed: yes / no
```

### Test refactor / test split gate

テストファイルを削除・分割・大きく再編した場合は、旧テストの coverage loss を確認する。

出力には最低限この表を含める。

```text
Deleted/replaced test coverage:
- old test/file:
  behavior previously covered:
  replacement test/file:
  replacement strength:
  gaps:
  blocker finding needed: yes / no
```

`go test` 通過だけで replacement checked としない。

### Redaction / output sink gate

secret masking / redaction / sanitization、または prompt / log / UI preview / handoff JSON へ external input を出す差分では、raw secret value が最終出力 sink に到達しないことを確認する。

最低限確認すること:

- redaction / sanitization owner が prompt、UI、adapter、caller ごとに散っていないか。
- raw data と sanitized data の境界が説明できるか。
- output sink の実装から、実際に出力される string field を inventory したか。
- selected text、input values、URL query / fragment、title、labels、metadata、provider/tool output など sibling fields を横展開で見たか。
- URL redaction では query、fragment、decoded value、encoded / nested URL value を見たか。
- origin / path を残す仕様なら、secret value だけが redacted される test があるか。
- redaction owner の unit test だけでなく、prompt / handoff / log / UI preview など final sink 経由の leak test があるか。
- raw secret literal が最終出力に含まれない negative case があるか。

出力には最低限この表を含める。

```text
Redaction/output sink audit:
- sink implementation:
- source field:
  raw source:
  sink:
  redaction owner:
  raw-to-sanitized boundary:
  sibling fields checked:
  leak tests:
  key-side URL case:
  value-side URL case:
  encoded/nested URL case:
  edge cases:
  gaps:
  blocker finding needed: yes / no
```

## Independent verification

可能な範囲で独自検証する。

許可される確認:

- read files
- search
- git diff/status/show/grep
- rg
- focused tests
- existing tests
- build
- lint

注意:

- production code は変更しない。
- repo に temporary file を残さない。
- テスト等が成果物を生成する場合は、上と同じ対象パスで実行前後の状態を確認する。
- passing tests だけで verified としない。何を証明し、何を証明していないかを書く。
- command を実行できない場合は、`not run` と理由を書く。

検証は仮説単位で扱う。

```text
hypothesis:
signal:
verification:
result: confirmed / disproved / inconclusive
action:
```

## Finding rules

Actionable finding として出してよい条件:

- current changes が原因である、または current changes が既存リスクを悪化させている。
- behavior / contract / state / config / test coverage / generated docs への具体的影響がある。
- evidence path と root cause が説明できる。
- fix direction が書ける。
- 可能なら independent verification で confirmed または strongly supported になっている。

Actionable finding にしないもの:

- 好みの設計
- 将来の大規模改善
- current changes と無関係な既存負債
- 証拠のない疑い
- すでに別の valid test / code path で閉じているもの

既存負債を見つけた場合:

- current changes で悪化していないなら `Existing risk / not caused by this diff` に落とす。
- blocker finding にはしない。

## Sibling scan

同じ原因が対象内の別経路に波及するか調べる。外部の呼び出し元を読むときも、対象内の差分が与える影響を確かめる範囲に限る。

見るもの:

- 同じ helper / fallback / default を使う他の call site
- 同じ provider / model / config key / command の sibling
- manual path を直したなら auto path
- auto path を直したなら manual path
- warning path を直したなら actual execution path
- production を直したなら tests / docs / generated
- test helper を直したなら他の tests で同じ helper misuse
- persistence 変換を直したなら save/load/replay path
- sandbox/security policy を直したなら attached/detached/double-dash/sibling command variants
- redaction/masking を直したなら同じ context から最終出力に出る sibling fields
- URL redaction を直したなら query/hash、encoded key、multiple params、non-secret params preservation

## Severity

Use:

- P0: data loss, security boundary break, destructive behavior, release-blocking crash
- P1: correctness regression, broken contract, wrong owner causing real behavior bug, serious test coverage loss
- P2: edge case bug, compatibility gap, meaningful missing validation/test
- P3: minor issue, docs/generated drift with low runtime risk

Prefer P1/P2 for real review findings.
Do not inflate style issues into P1/P2.

## Output format

Findings がある場合:

```text
Findings:

1. [severity] title
- root cause:
- evidence:
- affected paths:
- why this is a real bug/regression:
- independent verification:
- sibling scan:
- fix direction:
- remaining risk:
```

指摘がなく、対象範囲で必要な確認を終えた場合は `No blocker findings.` と書き、次を簡潔に添える。

- レビューした差分の範囲（staged・unstaged・untracked を含むか）と、確認した契約・経路。
- 実行した検証と結果。確認できなかった範囲があれば、結論への影響。
- その差分に該当する個別監査の結果。契約変更、コマンド実行ポリシー、テストの削除・置換、出力時のマスキングには、それぞれ該当する節の監査表を添える。対象外の表と空欄は省く。

対象内に結論を左右する未確認事項が残る場合は、次の未完了形式を使う。

Review が完了していない場合:

```text
Review incomplete.

Reason:
- ...

Review scope completed:
- staged:
- unstaged:
- untracked:

Missing required gates:
- ...

Unverified / verification needed:
- ...

Do not treat this as No blocker findings.
```

## Final constraints

- Keep the review read-only.
- Do not say “looks good” without scope, commands, impact, and unchecked impact.
- 指定範囲内の未追跡ファイルも確認する。
- Do not stop after the first finding.
- Do not trust completion reports.
- Do not treat passing tests as proof of unchanged behavior.
- Do not report internal scratch notes. Final output only.
- Do not output `No blocker findings` until all applicable change-type gates are completed.
- If the diff changes validator/schema/policy behavior, include a Contract coverage audit even when there are no findings.
- If sandbox/command policy changed, include a Policy matrix even when there are no findings.
- If tests were deleted, moved, split, or heavily refactored, include Deleted/replaced test coverage even when there are no findings.
- If redaction/masking/sanitization or output sink behavior changed, include Redaction/output sink audit even when there are no findings.
- If a required audit was not performed, say `Review incomplete` instead of `No blocker findings`.
- 判定の対象は依頼されたパスと差分の種類に限る。対象外の未追跡ファイルはレビューの完了条件に含めない。
- If tests were deleted, moved, or split, do not say `No blocker findings` until replacement coverage is mapped.
- If redaction/output sink audit is required, do not say `No blocker findings` until raw-to-sanitized boundary, sibling fields, and leak tests are mapped.
- If redaction/output sink audit is required, do not say `No blocker findings` until the final output sink implementation has been inventoried for emitted string fields.
- 対象内で確認した契約違反は指摘し、結論を左右する未検証事項は `Review incomplete` の理由に書く。
