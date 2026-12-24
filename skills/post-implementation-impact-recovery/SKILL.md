---
name: post-implementation-impact-recovery
description: 実装後の差分で、手動と自動の片側だけが古い挙動をするなど、今回の変更による影響漏れが疑われるときに使う。期待する挙動を確認し、依頼範囲で確認できた漏れを修正・検証する。
---

# Post Implementation Impact Recovery

この skill は、実装後に「影響範囲が足りなかった」「契約を壊したかもしれない」「片側 path だけ直して反対側が未対応」と分かった時に使う。
reviewer finding が出た後だけでなく、Goal の最後や大きめの実装完了前に、実装者自身が current diff を recovery 対象として自己監査する時にも使う。

直前の差分と期待する契約を対応づけ、呼び出し元から実際の挙動を確かめる。調査・計画・レビューだけの依頼は報告までとする。実装・修正の依頼では、契約の食い違いを直す判断と、挙動を保って構造を整理する判断を分ける。

## When to use

- 実装後に shared contract の影響範囲不足が疑われる。
- Goal / 計画書で Final-A impact audit、implementation completion audit、quality floor audit などが要求され、実装完了前に current diff の impact 漏れを潰したい。
- reviewer finding がまだ無くても、provider-facing projection / prompt compaction / redaction / summarization / classifier / status report / runtime policy を触った。
- strict-diff-review の finding で contract mismatch / missing path / docs-generated-config drift が出た。
- 関数シグネチャ、type、config、serialized format、runtime behavior、API/CLI output、user-visible behavior を変えた後、caller / test / docs / generated / config の追従漏れがありそう。
- read path を変えたが write / save / migration / replay path が未確認。
- manual path を変えたが auto / background path が未確認。
- warning / display path を変えたが actual execution path が未確認。
- success path を変えたが error / retry / recovery path が未確認。
- test helper / fake / fixture が古い contract のまま、または実装都合に引っ張られている。

## When not to use

- 実装前の impact map が目的。この場合は `shared-contract-change` を使う。
- read-only review が目的。この場合は `strict-diff-review` を使う。
- 原因不明のテスト失敗や既知バグ調査が目的。この場合は `bug-investigation` を使う。
- 外部挙動を変えずに構造だけ整える目的。この場合は `post-implementation-refactor` を使う。
- 文言や単一箇所の局所修正で、実装とテストの構造を確認し、ほかの経路への影響漏れがないと分かった場合。
- 今回の契約と無関係な整理や再設計。

## Hard rules

- 実装前・途中・初回検証前と各修正の前後に、実装とテストの構造を確認する。指摘文から保証を自動で増やさず、採用した原因の別経路と維持する正常対照を修正前後に確かめる。
- 対象の差分、修正する契約、今回変えるはずだった挙動、依頼と採用した修正の範囲を先に確認する。
- 未テストの経路は、まず期待結果と照合する。壊れる入力、失敗するテスト、または食い違いを示す具体的なコード経路があれば、直前の変更との関係を確かめる。
- 期待どおりなら挙動の変更は不要。判断に必要な検証ができない場合は、未確認の経路と理由を報告する。
- finding がある場合、指摘文を「実装すべき contract」ではなく「壊れた contract の症状」として扱い、同じ分類ミス / 情報欠落ミスが sibling surface にないか確認する。
- `make ci-check` や package test の通過だけで impact recovery を完了扱いしない。focused counterexample / contract test / caller 経由 test のどれで gap を閉じたかを示す。
- 初回の指摘から期待の根拠、挙動を決める場所、直接の利用側、同じ判断の別経路、最終結果と検出するテストをたどる。実装とテストのどちらに原因があるか、両方の整理が要るかを確認する。
- 仕様を広げる必要が出た場合は、ユーザー要求または既存 contract から根拠を示す。
- 根拠のない挙動変更を混ぜない。
- unrelated refactor を混ぜない。
- テストを弱めない。
- compatibility / migration / existing state を壊す可能性がある場合は、未確認のまま完了扱いしない。
- 例外や重複が増える、同じ判断に別の指摘が戻る、正常と拒否が交互に壊れる、状態の同一性や順序が曖昧なら、初回から部分修正を止め、判断の置き場と検証方法を見直す。

## Workflow

### 0. Recovery scope

まず現在の差分と stage 状態を確認する。

```bash
git status --short
git diff --stat
git diff --name-status
git diff
git diff --cached --stat
git diff --cached --name-status
git diff --cached
git ls-files --others --exclude-standard
```

確認すること:

- staged / unstaged / untracked の有無
- production / test / docs / generated / config の分類
- shared contract に見える変更
- 削除・rename・move
- generated / docs / examples の追従要否

### 1. Contract gap classification

問題を次に分類する。

- `MISSING_IMPACT`: 触るべき caller / path / tests / docs / generated / config が未対応。
- `BROKEN_COMPAT`: 既存 config / persisted state / serialized data / public output / old caller を壊した。
- `WRONG_CONTRACT`: 実装した contract が要求・既存仕様と違う。
- `PARTIAL_PATH`: read/write、manual/auto、warning/actual、success/error、local/remote の片側だけ対応。
- `TEST_DRIFT`: test / fake / fixture が production contract とズレた。
- `DATA_LOSS`: provider-facing projection / prompt / compact / redaction / summary で、raw には残るが model が必要な data-bearing content を読めなくした。
- `CLASSIFIER_PRECEDENCE`: success/failure、safe/unsafe、current/old、finding/non-finding、official/unknown などの分類優先順位が誤り、強い evidence を弱い marker が上書きしている。
- `HELPER_OVERGENERALIZATION`: 意味の違う family / surface / side effect / data output を汎用 helper にまとめ、保守上ではなく correctness 上の分岐漏れを生んでいる。
- `STRUCTURAL_ONLY`: contract は閉じており、残りは構造整理だけ。

`STRUCTURAL_ONLY` を含め、挙動と構造の処置を「3. Repair decision」で決める。

### 1.5 Counterexample-first gate

期待する結果を仕様・依頼・既存データの契約から決め、既存テストか小さな確認で観測する。

- 指摘や疑いがある場合は、その主張を判別できる入力を使う。手動と自動の片側が未対応なら、同じ入力を両方の入口から通す。
- 保存に影響する場合は、`test-coverage-improvement` の「利用者の入口から結果を確かめる」を参照する。例えば保存処理単体が通っても、画面が失敗時に成功を表示したり、CLI が別の保存先を読んだりする。通常時と障害時で、利用者が受け取った結果、再訪時の値、復旧後の再試行で残ったデータを照合し、どの操作から期待とずれたかを確かめる。
- DB更新がほかの処理と重なる変更では、ロック待ちの間の再送・後続の読み取り・サーバー停止など、順番によって結果が変わりそうなケースを選んで試す。呼び出し元が受け取った応答と、処理後に別のDB接続から読み取った確定データの両方をテストで確認する。
- counterexample が作れない場合: どの既存 test / code path / invariant が代わりに contract を固定しているかを書く。単に「再現できない」で終わらない。
- 修正後は、その counterexample が期待 contract を固定していることを確認する。

### 1.55 Best-fix test closure map

レビューや自己点検の指摘を修正計画へ変換するときは、次のうち該当する内容を既存の仕事記録に短く残す。局所修正でよい場合も、挙動を決める箇所と再発を検出するテストを明確にする。

```text
finding:
symptom:
root cause:
owner / source of truth:
repair level: owner fix / boundary refactor / test-boundary refactor / split task / no change
tests that should fail before repair:
- owner unit / counterexample:
- caller path / integration:
- final observation assertion:
- negative or sibling case:
```

finding 種別ごとの標準 test closure:

- caller / path 漏れ: helper 直叩きだけで終わらせず、実際の caller package / public entrypoint から contract test を置く。
- report / status / counter 漏れ: policy owner の unit test だけでなく、最終 report / status / user-visible output を caller 経由で assert する。
- classifier precedence 漏れ: owner function に strong success / strong failure / weak marker matrix を置き、必要なら caller の final classification / report reason も assert する。
- provider-facing data loss / leak: raw history に残ることと model-visible projection に残ることを分けて assert する。redaction は final sink leak test で閉じる。
- state / config / lifecycle 漏れ: initialization owner、read/write、load/save、default/fallback、manual/auto のうち影響する反対側 path を caller 経由で固定する。
- helper overgeneralization: semantic role が違う family を同じ helper strategy で扱ってよいかを sibling case で固定する。無理なら owner 側で strategy を分ける。
- test drift / fixture drift: production 修正だけで閉じず、fake / fixture / assertion helper が古い contract を隠していないか確認し、必要なら `test-boundary-refactor` に移行する。

どの試験で再発を検出するかを示す。テストを追加しない場合は、既存の検査で同じ誤りを検出できる根拠や、実行できない理由と代替検証を具体的なファイル・関数と結び付ける。

### 1.6 Mandatory gates by change type

該当する差分では、impact closure map に以下の gate を必ず追加する。

#### Provider-facing data-loss gate

provider-facing history / prompt / projection / compaction / redaction / summarization を触った場合に使う。

- output を `operation-log` / `validation-log` / `data-bearing` / `credential-or-sensitive` / `side-effect-record` / `unknown` に分類する。
- raw artifact / persisted history に残るだけでは十分と扱わない。provider-facing prompt から消えても、同じ turn 以降の model が必要情報を取得できる rehydrate path があるか確認する。
- rehydrate 不能な `data-bearing` / `unknown` output は丸ごと omit 禁止。keep、または first/last compact、selected evidence、hash + retained excerpt など情報を残す strategy にする。
- `curl` / `wget` / HTTP client / database query / MCP result / web search / file dump / command output that returns JSON or table は data-bearing として疑ってから判定する。
- secret / credential を含む場合は、data preservation より redaction / keep 禁止 policy を優先し、final sink leak test を置く。

#### 出力の保護

秘密情報や外部入力の出力に関わる場合は、初回から、指摘の有無や繰り返しを問わず確認する。`strict-diff-review` の `references/execution-and-output.md` の「秘密情報・外部入力の出力」に従い、変更の影響を受ける全出力先と、同じ保護契約で漏えいが疑われる既存の入口を列挙する。

- パッケージをまたいでも最終出力から入力へたどる。出力し得るすべての文字列について、外部由来のメタデータを含めて保護を担う箇所を特定する。秘密値の除外が必要な経路では各項目を `sanitized` / `validated-constrained` / `generated` / `not emitted` に分類する。URL は秘密を含むキーと、通常のキーに秘密値が入る場合も確認する。
- 非公開原本を保つ契約は、保存や利用が許される範囲と完全性を別に記す。各経路で架空の秘密値と正常対照を使い、出力先ごとの条件を最終結果まで検証する。実際の秘密値を使わない。資料や経路を確認できなければ保留する。

#### Classifier precedence matrix gate

classifier / detector / reason / status / verdict / prompt reduction status を触った場合に使う。

次の matrix をテストまたは明示確認する。

```text
input:
strong success evidence:
strong failure evidence:
weak failure marker:
expected classification:
implementation evidence:
test:
```

- strong success evidence: `exit=0`, `ok`, successful JSON status, completed report, explicit pass marker。
- strong failure evidence: non-zero exit, `FAIL` line, explicit error status, rejected validation, panic with non-zero exit。
- weak failure marker: expected `exception`, `traceback`, `panic:` text inside passing test/log, quoted error text, docs snippet。
- strong evidence がある場合、weak marker だけで分類を上書きしない。
- success と failure が同居する場合の precedence を owner function で一箇所に寄せる。

#### Generic helper strategy gate

新しい汎用 helper / placeholder / fallback / wrapper が複数 family を処理する場合に使う。

- 各 family の semantic role を列挙する。
- helper が同じ strategy を適用してよい根拠を示す。
- data-bearing、side-effect-only、sensitive、validation、current/finding evidence が混ざるなら、同じ helper で丸ごと omit しない。
- helper が原因で strategy 分岐が増えた場合は、policy owner 側に strategy enum / classifier / dedicated builder を置く。call site special case で逃がさない。

### 2. Impact closure map

変更された contract ごとに、該当する surface を `checked` / `fixed` / `not applicable` / `not checked` で整理する。

- owner / source of truth
- direct callers / references
- sibling implementations
- public API / CLI / UI output / error message
- config / env / default / validation / unknown path
- serialized / persisted state / migration / replay
- read / write / save / load
- manual / auto / background
- warning / display / actual execution
- success / error / retry / recovery
- tests / fixtures / fakes / snapshots
- docs / generated / examples
- mandatory gates: provider-facing data-loss / 出力の保護 / classifier precedence / generic helper strategy の該当有無と結果

`not checked` は理由と残リスクを書く。重要 path が `not checked` のままなら完了扱いしない。

指摘が連続した場合や、初回でも部分修正を止めた場合は、次の各経路を確認して結果を記録する。対象外は該当しない理由をまとめてよい。

- owner package の unit test
- caller package 経由の lifecycle / integration test
- explicit override path
- default / fallback path
- user-injected state を保持する path
- managed state を再生成する path
- shared context を読む path と書く path
- warning / display path と actual execution path

### 3. Repair decision

未検証の経路は先に確認する。契約の食い違いと構造の問題をそれぞれ判定し、どちらかに必須の修正が残れば完了にしない。元の依頼で修正を求められた既存不具合は、直前の差分の影響漏れと区別し、元の仕事で引き続き修正する。

#### 契約の食い違い

`FIX_NOW` は、次のすべてを満たす場合に選ぶ。

- 期待する契約と実際の食い違いを、失敗する入力・テスト・具体的なコード経路のいずれかで示せる。
- 直前の差分が食い違いを生んだ、または意図した仕様変更が対になる経路に届いていないことを説明できる。
- 修正が今回の依頼範囲に含まれる。テスト・資料だけにずれがある場合は、その箇所を修正する。

`SPLIT_TASK` は、次のように別の判断や仕事が必要な場合に選ぶ。分割しても、受け入れ条件の違反や重大・影響不明の問題は処置が済むまで保留する。

- 今回の差分より前からある範囲外の問題など、修正が依頼範囲を超える。根拠と影響を報告する。
- 別の共有契約の変更、データ移行、公開仕様の決定が必要になる。

`NO_CHANGE` は、確認した入力・経路が期待どおりで挙動の修正を要しない場合に選ぶ。検証できなかった場合は判定を保留し、`not checked` と理由を記録する。

#### 挙動を保つ構造の整理

`post-implementation-refactor` の `MUST` / `SHOULD` / `NO` で判定する。例えば本体と同じ分類で期待値を作り回帰を見逃すテストは、挙動が契約どおりでも `NO_CHANGE` と `MUST` の組み合わせになる。実装やテストを整理できない事情があり保証が未確認なら保留する。

### 4. Repair execution

依頼範囲で契約の食い違いを直すのは `FIX_NOW` のときだけ。これとは別に、承認範囲の `MUST` は `NO_CHANGE` の場合もこの作業で整理する。確認した入力と期待値を残し、修正後に同じ操作を再実行する。

- contract owner / source of truth 側を修正する。
- call site special case で逃がさない。
- counterexample test を先に追加または更新し、修正でその contract を固定する。
- read/write、manual/auto、warning/actual、success/error の反対側 path を合わせる。
- raw → normalized → sanitized → final output の片側だけを直さない。final output serializer が raw 型を直接読める状態なら、型境界または caller contract も合わせて閉じる。
- provider-facing compact の修正では、raw preservation と model-visible preservation を分けて扱う。raw に残っていることを provider-facing data loss の修正根拠にしない。
- classifier 修正では、判定順序を owner function へ寄せ、弱い marker が強い success / failure evidence を上書きしない test を置く。
- 汎用 helper 修正では、意味が違う family を同じ placeholder strategy で処理し続けない。必要なら strategy を分ける。
- compatibility が必要な場合は fallback / migration / validation を owner に置く。
- tests / fixtures / fakes を production contract に合わせる。
- docs / generated / examples が source of truth から派生する場合は、所定の生成コマンドを使う。

### 4.5 修正後の確認

修正ごとに実装とテストの構造を見直し、当初の不具合、正常対照、同じ契約を使う経路を確認する。意図して変える動作と維持する動作を分け、検出力を確認する。回帰や必要な整理が残れば修正に戻る。

### 5. Verification

- focused test を先に実行する。
- mandatory gate に対応する counterexample test を実行する。
- shared behavior に触れた場合は package-level test / build / lint を実行する。
- provider-facing projection / prompt compaction を触った場合は、caller 経由の test または prompt/projection DTO test を実行する。
- generated / docs / config に触れた場合は生成元と差分を確認する。
- 実行できない command は理由と残リスクを書く。

## Final report

既存の仕事記録と検証結果を参照し、以下を簡潔にまとめる。共通の根拠を指摘ごとに転記する必要はない。

- recovery 対象にした直前 diff / finding
- gap classification
- counterexample / mandatory gate の結果
- impact closure map の要約
- 契約の食い違いと構造の整理それぞれの判定、または判定を保留した理由
- 実施した修正
- 明確にした owner / source of truth
- compatibility / contract を閉じた根拠
- 対になる経路で確認した結果
- best-fix test closure map の要約。どの test / invariant が次回同種 finding を落とすか、または test を追加しない理由
- 実行した test / command
- 残した `SPLIT_TASK` または `post-implementation-refactor` 候補
- 残る risk

## Style constraints

- 日本語で報告する。
- 報告には、期待した結果、観測した結果、差分との関係を示す。
- `適切に`、`必要なら`、`十分に` だけで完了条件を書かない。
- finding がある場合は、修正対象の file / function / path を具体的に示す。
