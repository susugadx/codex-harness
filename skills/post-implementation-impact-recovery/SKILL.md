---
name: post-implementation-impact-recovery
description: 実装後の差分で、手動と自動の片側だけが古い挙動をするなど、今回の変更による影響漏れが疑われるときに使う。期待する挙動を確認し、依頼範囲で確認できた漏れを修正・検証する。
---

# Post Implementation Impact Recovery

この skill は、実装後に「影響範囲が足りなかった」「契約を壊したかもしれない」「片側 path だけ直して反対側が未対応」と分かった時に使う。
reviewer finding が出た後だけでなく、Goal の最後や大きめの実装完了前に、実装者自身が current diff を recovery 対象として自己監査する時にも使う。

直前の差分と期待する契約を対応づけ、呼び出し元から実際の挙動を確かめる。調査・計画の依頼は根拠の報告までとする。本体を直すのは、今回の差分で生じた食い違いを示せて、依頼に修正が含まれる場合に限る。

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
- typo、文言変更、comment-only、単一 owner の局所修正。
- unrelated cleanup や大規模再設計。

## Hard rules

- 修正する契約と採用範囲を先に確認する。指摘文から保証を自動で増やさず、採用した原因の別経路と維持する正常対照を修正前後に確かめる。

- 対象となる差分、今回変えるはずだった挙動、修正を依頼された範囲を確認する。
- 未テストの経路は、まず期待結果と照合する。壊れる入力、失敗するテスト、または食い違いを示す具体的なコード経路があれば、直前の変更との関係を確かめる。
- 期待どおりなら本体の変更は不要。判断に必要な検証ができない場合は、未確認の経路と理由を報告する。
- finding がある場合、指摘文を「実装すべき contract」ではなく「壊れた contract の症状」として扱い、同じ分類ミス / 情報欠落ミスが sibling surface にないか確認する。
- `make ci-check` や package test の通過だけで impact recovery を完了扱いしない。focused counterexample / contract test / caller 経由 test のどれで gap を閉じたかを示す。
- ユーザーが「最善の修正案」「堅牢な修正計画」「owner から直す」と求めている review follow-up では、最小 patch を default にしない。finding を owner / source of truth / caller / final observation / test closure へ分解してから修正方針を出す。
- 仕様を広げる必要が出た場合は、ユーザー要求または既存 contract から根拠を示す。
- 根拠のない挙動変更を混ぜない。
- unrelated refactor を混ぜない。
- テストを弱めない。
- compatibility / migration / existing state を壊す可能性がある場合は、未確認のまま完了扱いしない。
- 同じ原因の指摘が続いたら、判断を共有する呼び出し元と対になる経路を確認する。挙動を保つ追加整理は、依頼に含まれ、解消すべき構造上の問題がある場合に行う。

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

`STRUCTURAL_ONLY` は構造上の所見として扱う。自己点検では該当する問題がなくてもよい。試した入力と観測結果が契約どおりなら `NO_CHANGE` とする。

### 1.5 Counterexample-first gate

期待する結果を仕様・依頼・既存データの契約から決め、既存テストか小さな確認で観測する。

- 指摘や疑いがある場合は、その主張を判別できる入力を使う。手動と自動の片側が未対応なら、同じ入力を両方の入口から通す。
- DB更新がほかの処理と重なる変更では、ロック待ちの間の再送・後続の読み取り・サーバー停止など、順番によって結果が変わりそうなケースを選んで試す。呼び出し元が受け取った応答と、処理後に別のDB接続から読み取った確定データの両方をテストで確認する。
- counterexample が作れない場合: どの既存 test / code path / invariant が代わりに contract を固定しているかを書く。単に「再現できない」で終わらない。
- 修正後は、その counterexample が期待 contract を固定していることを確認する。

### 1.55 Best-fix test closure map

reviewer finding や self-audit finding を修正計画へ変換するときは、次の map を短く作る。これは最小 patch を禁止するものではない。最小 patch でよい場合も、owner と再発防止 test が明確なことを確認する。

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

最善修正案を出す場合、計画には「どの test が次回この finding を落とすか」を含める。test を追加しない場合は、既存 test / invariant / caller path が同じ failure を落とす根拠を file / function 単位で書く。

### 1.6 Mandatory gates by change type

該当する差分では、impact closure map に以下の gate を必ず追加する。

#### Provider-facing data-loss gate

provider-facing history / prompt / projection / compaction / redaction / summarization を触った場合に使う。

- output を `operation-log` / `validation-log` / `data-bearing` / `credential-or-sensitive` / `side-effect-record` / `unknown` に分類する。
- raw artifact / persisted history に残るだけでは十分と扱わない。provider-facing prompt から消えても、同じ turn 以降の model が必要情報を取得できる rehydrate path があるか確認する。
- rehydrate 不能な `data-bearing` / `unknown` output は丸ごと omit 禁止。keep、または first/last compact、selected evidence、hash + retained excerpt など情報を残す strategy にする。
- `curl` / `wget` / HTTP client / database query / MCP result / web search / file dump / command output that returns JSON or table は data-bearing として疑ってから判定する。
- secret / credential を含む場合は、data preservation より redaction / keep 禁止 policy を優先し、final sink leak test を置く。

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
- mandatory gates: provider-facing data-loss / classifier precedence / generic helper strategy の該当有無と結果

`not checked` は理由と残リスクを書く。重要 path が `not checked` のままなら完了扱いしない。

レビュー指摘が連続した場合は、最新の指摘箇所だけでなく、次の surface を impact closure map に必ず含める。

- owner package の unit test
- caller package 経由の lifecycle / integration test
- explicit override path
- default / fallback path
- user-injected state を保持する path
- managed state を再生成する path
- shared context を読む path と書く path
- warning / display path と actual execution path
- 同じ security / redaction contract で review finding が連続した場合は、output sink inventory を作り、全 emitted string field の sanitization owner と final sink leak test を閉じる。
- raw capture / DTO、normalized domain 型、sanitized output 型、final response serializer が複数 package にまたがる場合は、field 単位の局所修正で止めない。実際の final sink から逆算し、各 emitted field を `sanitized` / `validated-constrained` / `generated` / `not emitted` に分類して closure map に含める。
- metadata と見える field でも raw / external input 由来なら trusted 扱いしない。screenshot metadata、browser metadata、provider metadata などは sanitize owner または validate owner を closure map に含める。
- URL redaction が関係する場合は、secret-bearing key、benign key + secret-like value、encoded / nested URL value、query、fragment を impact closure に含める。

### 3. Repair decision

次の順で判定する。未テストだけなら先に検証し、期待結果との食い違いが確認できるまで本体を変更しない。

`FIX_NOW` は、次のすべてを満たす場合に選ぶ。

- 期待する契約と実際の食い違いを、失敗する入力・テスト・具体的なコード経路のいずれかで示せる。
- 直前の差分が食い違いを生んだ、または意図した仕様変更が対になる経路に届いていないことを説明できる。
- 修正が今回の依頼範囲に含まれる。テスト・資料だけにずれがある場合は、その箇所を修正する。

`SPLIT_TASK`:

- 確認した問題が今回の差分より前からある、または修正が依頼範囲を超える。根拠と影響を報告する。
- 別の共有契約の変更、データ移行、公開仕様の決定が必要になる。

`NO_CHANGE`:

- 確認した入力・経路が期待どおりで、本体の修正を要しない。検証できなかった場合は判定を保留し、`not checked` と理由を記録する。
- 挙動が正しく、構造整理だけが残る。

### 4. Repair execution

`FIX_NOW` の対象だけを修正する。確認した入力と期待値を残し、修正後に同じ操作を再実行する。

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

実装修正中に構造整理が必要になった場合:

- contract を閉じるために必要な整理は実施する。
- behavior-preserving な後片付けは `post-implementation-refactor` に残す。

### 4.5 修正後の確認

当初の不具合と、同じ契約を使う経路を確認する。別の構造整理が役立ちそうなら、具体的な箇所と理由を報告する。指摘の件数や helper を追加したことだけで別の作業を始めない。

### 5. Verification

- focused test を先に実行する。
- mandatory gate に対応する counterexample test を実行する。
- shared behavior に触れた場合は package-level test / build / lint を実行する。
- provider-facing projection / prompt compaction を触った場合は、caller 経由の test または prompt/projection DTO test を実行する。
- generated / docs / config に触れた場合は生成元と差分を確認する。
- 実行できない command は理由と残リスクを書く。

## Final report

必ず以下を含める。

- recovery 対象にした直前 diff / finding
- gap classification
- counterexample / mandatory gate の結果
- impact closure map の要約
- `FIX_NOW` / `SPLIT_TASK` / `NO_CHANGE` の判定、または判定を保留した理由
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
