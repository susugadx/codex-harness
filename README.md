# codex-harness

複数の開発プロジェクトや技術調査などで使う Codex の作業ルール、Skills、レビュー手順を管理する。

## 日常版を使う

Windows で正式配布後は、新しいチャットで「CSV の空行を除外する修正を実装して。既存の引用符処理は維持して」のように目的と条件を伝える。本人の実装依頼には [日常手順](AGENTS.md) の条件付きマージと安全な同期まで含む。「ローカル検証まで。commit・push なし」などの制限を優先する。相談・調査・設計・レビューだけでは変更しない。

相談した親が目標ごとに[統括](docs/work.md#別チャットへの委任と統括)を続け、本人が選んだモデル・推論強度・速度を保つ。[壁打ち](docs/work.md#orca-で担当を確認する場合)ではどのモデルも資料を調べ、別案や反論を出せる。[Gemini・Claude から実装候補を受け取る](docs/gemini.md)場合は親が検証して取り込む。実装依頼では[設計顧問を呼ぶ条件](AGENTS.md#設計顧問)を確認する。単独実装でも必須の検査は同じ。調査や設計で委任するときも[モデル選択](AGENTS.md#サブエージェントのモデル選択)に従う。

初めて使うときは [Windows の個人規約](policy/windows/AGENTS.md)と[配布・復元](docs/distribution.md)を確認する。配布後は固定した SHA の [共通規約](AGENTS.md)から操作ごとの手順を読む。新規案件では Issue の有無にかかわらず、[技術選定](policy/windows/AGENTS.md#プロジェクトの初期化とセキュリティ)を済ませてから[案件の手順](templates/project/AGENTS.md)を整える。

## どこを読むか・直すか

| 目的 | 判断と手順の所在 |
| --- | --- |
| Codex・Orca で同じディスクを使う | [空き容量の測定、並行予約、終了と整理](docs/space.md)。[共通コマンド](scripts/space.mjs)を呼ぶ処理に適用する |
| 作業の許可、停止・再開、必須検査、所見の採否と統合 | [共通規約](AGENTS.md)。安全条件は [SECURITY.md](SECURITY.md)、案件固有の制約は各案件の規約 |
| 担当の選択、起動と引き継ぎ | [モデル選択](AGENTS.md#サブエージェントのモデル選択)と[委任・台帳の操作](docs/work.md)、[Windows・Orca での実装依頼](docs/implementation.md)。担当自身の責務は [agents](agents)、作業別の手順は [Skills](skills) |
| 新規案件の検査を自動化する、既存の検査を引き継ぐ | [初回の技術選定と自動化](policy/windows/AGENTS.md#プロジェクトの初期化とセキュリティ)、[案件の検査と復旧](templates/project/AGENTS.md#検査と復旧)、[検査計画](docs/check-plan.md) |
| 検査を進める | [工程の実行と中断時の回収](docs/check-phase.md)、[進捗](docs/check-status.md)、[原本の照合](docs/check-proof.md)、[統合前後の照合](docs/review-evidence.md#統合前後の照合) |
| 開発中の手戻りを減らす | [反復の原因を調べる](docs/continuous-improvement.md#開発中に反復の原因を探す)、[新規・既存案件で利用結果を比較する](docs/project-evaluation.md)、[ハーネス自身に適用する](docs/self-check.md) |
| 専用レビューを起動する | [実行権限](AGENTS.md#ローカルレビューの実行権限)を先に確認し、[取得と照合](docs/review-evidence.md#レビューの確認)へ。担当に届ける禁止文はルートと[案件の雛形](templates/project/AGENTS.md)にも置く |
| 検査結果を確かめる | [検査と終了判定](docs/review-evidence.md)、[仕事記録](templates/work-item.md)、[判定コード](scripts/lib/work.mjs)。観測は[チーム観測](docs/team-observation.md)、過去の判断は [ADR](docs/adr-daily.md) |
| 管理原本を配布する、案件資料を引き継ぐ | [配布と復元](docs/distribution.md)、[成果物の保存と登録](docs/artifact-handoff.md)。どちらも本人の承認範囲を確認する |

以下では従来の見出しからも該当する手順を開ける。

### GitHub の進捗を見る

「一覧に検索を追加して」のような実装依頼から親が[進捗共有](AGENTS.md#github-での進捗共有)の要否を判断する。共通ハーネス自身は[非公開の開発計画](https://github.com/users/susugadx/projects/1)で優先度・保留のラベルや親子関係を見て、Issue から判断の経緯、PR から実装・レビュー・CI をたどる。他案件ではその案件用の共有先を使う。長期方針や技術選定は既存の Notion・ADR、検証原本と所見処置は非共有の仕事記録を参照する。

[Issue の書き方と受入例](skills/issue-driven-development/SKILL.md)を使い、判断の経緯は Issue に、次の判断に必要な要約は Project に残す。共通ハーネスの開発計画では次のように読む。

| 見たいこと | 見方 |
| --- | --- |
| 進行中と次の候補 | 「いま見る」 で Status、担当親、次の一手、統括と優先度ラベルを確認する。候補の表示だけで着手しない |
| 上位に残る判断 | 「親子関係」 で親を展開し、完了済みの子も含めて各行を見る。Parent issue は上位の課題、Blocked by は着手を妨げる依存。子がすべて完了しても親の採否は別に確かめる |
| 再開できる条件 | 「保留の内訳」 で保留理由と次の一手を読む。例えば親の実運転が承認待ちでも、子の限定試験には別の結果や制約があり得る |

[進捗共有の判断](AGENTS.md#github-での進捗共有)と[更新手順](skills/issue-driven-development/SKILL.md#github-の進捗を共有する)を参照する。

### 手元で開発状況を見る

親が[仕事記録](templates/work-item.md)と[検査原本](docs/review-evidence.md)を照合し、[表示を許可された要約](SECURITY.md#開発状況の表示)だけを手入力する。Windows の PowerShell 7.4 以降と Node.js 26 での架空例。生成に成功したときだけ新しいファイルに保存する。表示されたパスを Orca の標準プレビューで開く。

```powershell
& {
    $previousOutput = [Console]::OutputEncoding
    try {
        $OutputEncoding = [Text.UTF8Encoding]::new($false)
        [Console]::OutputEncoding = $OutputEncoding
        $html = '{"title":"帳票の改善","updatedAt":"12月1日 10時 JST","items":[{"id":"A","title":"印刷","owner":"担当A","stage":"担当終了","next":"統括が検査結果を照合","revision":"第2版・試行3","source":"検査記録3","review":"初回に余白を指摘、再検査中","decision":"顧問の提案を統括が採用し、見切れを修正","usage":"再検査分は未取得"}]}' | node scripts/render-dashboard.mjs
        if ($LASTEXITCODE -eq 0 -and $html) {
            $path = Join-Path $env:LOCALAPPDATA "dashboard-$(New-Guid).html"
            Set-Content -LiteralPath $path -Value $html -Encoding utf8NoBOM -ErrorAction Stop
            $path
        }
    } finally {
        [Console]::OutputEncoding = $previousOutput
    }
}
```

更新のたびに親が時点と各対象の最新の版・試行を選び直す。停止理由は `stage`、判断者と次の操作は `next` に書く。旧版の結果は `review` に版を添えて残し、`acceptance` には[統括の明示した受入記録](docs/work.md#指示と実行の照合)だけを書く。例の末尾3項目と `acceptance` は省略可。省略・空欄は未確認と表示する。項目をまたぐ推測や集計、台帳の更新はしない。

### Orca の Run と共通台帳を一緒に表示する

自分が担当を割り当てたローカル Run と、対応する一つの仕事の台帳を選ぶ。親が今回の依頼、Run と仕事・試行の対応を確認してから実行する。表示する識別子と範囲は [安全条件](SECURITY.md#開発状況の表示)を確認する。Orca 1.4.317 と Node.js 26 で確認。Windows の例では信頼できる Orca の実行ファイルをフルパスで渡す。

```powershell
$cli = Get-Command orca.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1 -ExpandProperty Source
# $runId と $ledgerDir は親が選んだ Run ID と非共有の台帳ディレクトリの絶対パス
node scripts/orca-dashboard.mjs $cli $runId $ledgerDir --live
```

表示された新しい HTML を標準プレビューやブラウザーで開く。開始時と、親が台帳か下の2ファイルを保存したときに、指定 Run の `task-list` と台帳を再取得する。担当の報告で親が再開したら、従来どおり試行を回収する。画面は10秒ごとに保存済みのページを再読込する。Orca だけに変化があり保存がなければ次の取得まで反映されない。Ctrl+C で終了。最終ページは時刻付きで残る。`--live` を省けば1回分を標準出力に返し、ファイルを作らない。

台帳には検査結果が入らない。レビューも出す場合は、親が台帳と同じディレクトリに次の2ファイルを UTF-8 JSON で保存する。検査の前に新しい回を指定し、同じ版でも受入条件や検査回が変わったら回を進める。入力を一部取得できなくても成功で補わない。

- `dashboard-current.json` に `{ reviewRound, targetId, head }`。回は正の整数。HEAD が未確定なら `head` は `null`。本人停止・設計再評価・承認待ちの間はそれぞれ `hold` を `user`、`design`、`approval` とし、再開判断まで維持する。
  [再開の照合](docs/resume.md)で追跡中の仕事は、先に共通コマンドの `hold` で保留を記録し、その結果を表示に反映する。解除も設計再評価は `assess`、本人指示は `instruct` で記録してから表示に反映する。
- `dashboard-review.json` に `{ reviewRound, input }`。`input` は今回の [finish 入力](docs/review-evidence.md#使い方) をそのまま使う。台帳・対象・検査回・HEAD と照合し、結果を再計算する。記録なしや不一致は未確認。既存の手動表示も使える。

照合できた検査では、所見の集計がなくても `finish` の判定を表示し、内訳は未確認とする。経路別の状態がない旧台帳では、正の件数が残る経路だけに記録件数を添える。検査の完了や所見なしとは判断しない。簡易集計から修正済み・未解決の件数は推定しない。停止や承認待ちなどの `hold` は判定より優先する。

Run のタスクと共通台帳の試行は別々に表示する。名前から同一担当と推測せず、割当終了後に古い担当を復元しない。タスクの終了、試行の回収、技術完了、統括の受入は別。表示だけでは再開・統合・配布を許可しない。

### 別チャットへの委任と統括

[本人の明示が必要な委任](AGENTS.md#適用範囲)と[統括・受入の手順](docs/work.md#別チャットへの委任と統括)

#### 担当別の依頼例

[実装と比較調査を分ける例](docs/work.md#担当別の依頼例)

### 担当の起動と照合

[役・モデルの指定と保存ターンの確認](docs/work.md#担当の起動と照合)

#### 難題の担当と計測

[推薦の入力と実行の照合](docs/work.md#難題の担当と計測)

#### 設計顧問への依頼

[相談する条件](AGENTS.md#設計顧問)と[初回・再相談の依頼例](docs/work.md#設計顧問への依頼)

### 並行開発の仮統合

[対象の隔離、中間状態の検査と再固定](docs/work.md#並行開発の仮統合)

### 正規検査の共有と並行実行

[原本の記録と並行できる検査](docs/review-evidence.md#正規検査の共有と並行実行)

### レビューの確認

[基準からの全差分と取得範囲](docs/review-evidence.md#レビューの確認)

#### ローカル専用レビューの自動起動

[承認根拠と経路の判断](AGENTS.md#ローカルレビューの実行権限)を先に確認し、[起動例と実効条件の照合](docs/review-evidence.md#ローカル専用レビューの自動起動)へ進む。

#### Cloud の徹底モードとレビュー結果

[設定の継続確認と最新 HEAD の結果](docs/review-evidence.md#cloud-の徹底モードとレビュー結果)

### コミット前後の照合

[検査時の対象と最終 HEAD の対応](docs/review-evidence.md#コミット前後の照合)

### 親が使う記録と終了判定

[台帳の作成・予約と停止条件](docs/work.md#親が使う記録と終了判定)

### 所見の処置と終了判定

[採否基準](AGENTS.md#所見の採否)と[終了判定の入力](docs/review-evidence.md#所見の処置と終了判定)

#### GitHub 案件

[commit 前と統合前の証拠](docs/review-evidence.md#github-案件)

#### GitHub を使わない案件と旧形式との互換性

[旧形式で確認する範囲](docs/review-evidence.md#github-を使わない案件と旧形式との互換性)

### 一時配布と復元の確認

[専用の一時領域での検証、復元と中断時の復旧](docs/distribution.md#一時配布と復元の確認)

### Windows 個人環境への正式配布

[配布承認、原本と適用先の照合、退避・復元](docs/distribution.md#windows-個人環境への正式配布)

## 成果物の保存と CTO への引き継ぎ

[既存資料の参照と新規公開の区別](docs/artifact-handoff.md)

### 新しく作った成果物

[生成元の予約、PowerShell の保存例、登録結果と再試行](docs/artifact-handoff.md#新しく作った成果物)

### 過去の資料を検討する

[本人が選んだ資料の候補と承認案](docs/artifact-handoff.md#過去の資料を検討する)

### 参照先を報告する

[保存・登録と取得の確認](docs/artifact-handoff.md#参照先を報告する)

## 管理範囲

| 管理先 | 置くもの |
| --- | --- |
| このリポジトリ | 共通の作業・開発原則、Windows 用の個人ルール原本、再利用する Skills、5役の定義、架空のコードを使った検証ケース |
| 各プロジェクト | テスト・ビルドコマンド、設計上の制約、プロジェクト固有の Skills、ブランチ・PR の運用 |
| 各端末 | 認証情報、信頼済みパス、MCP の接続・承認状態、個人の設定、開発環境の詳細な棚卸し |

## 個人ルールの原本と適用先

[policy/windows/AGENTS.md](policy/windows/AGENTS.md) が、このリポジトリで管理する Windows 用の個人ルールの原本。Windows では Codex のホームに置いた個人用 `AGENTS.md` が作業時に使われる。ルールを改訂したときは、原本と配置済みのファイルの内容を照合する。

Codex Cloud で必要な案件固有の手順や制約は、各プロジェクトの `AGENTS.md` で管理する。共通ルールを Cloud の作業にも適用する場合は、案件の `AGENTS.md` や作業の指示に必要な内容を反映する。

## 開発とレビュー

正規検査は [Node.js 26 LTS](https://nodejs.org/en/about/previous-releases) を使い、[検査コマンド](AGENTS.md#codex-harness-自体の検査)で TAP を明示する。出力形式の既定に依存せず合格・失敗・スキップを分けて記録する。CI の更新で利用者の実行環境は変更しない。

日常利用は Node.js 22 で固定 SHA の `.mjs` をそのまま実行できる。本体と依存先は従来どおり同じコミットの原本と照合する。以下はハーネスの開発時だけ行う。

1. `npm ci --ignore-scripts` で lock に固定した開発用依存を取得する。
2. 本体は `scripts/` の `.mts` を編集し、`npm run build` で生成した同名の `.mjs` と一緒に Git に含める。削除・改名時は旧生成物も確認して取り除く。生成元が異なるファイルや手書きの JS は自動で上書きしない。
3. テストと補助は `tests/` の `.mts` を直接実行する。本体への import は日常利用と同じ `.mjs`、試験補助への import は `.mts` を使う。検査専用の `scripts/check-types.mts` とテスト・補助には生成物を残さない。
4. `npm run check` は書き込まずに `scripts/` と `tests/` の全 `.mts` の型と生成物を照合する。`npm test --silent` は `tests/*.test.mts` を実行する。[生成物を追跡する理由と復元方法](docs/adr-daily.md#typescript-への段階移行)も参照。

- 小さな修正も[実装とテストの構造確認](AGENTS.md#実装とテストの構造確認)を通す。バグ修正では失敗を示すテストと正常対照を用意し、挙動を決めている箇所で直す。共有契約を変えるときは、その値を使う表示・実行や手動・自動の経路を確認する。
- 挙動を保つリファクタリングは、変更前後に同じテストを走らせて確かめる。
- 独立レビューは読み取り専用のセッションで行う。差分と呼び出し元を調べ、失敗する条件と根拠を親へ返す。
- 承認範囲と別途承認が必要な操作は [共通規約](AGENTS.md) と案件の制限を確認する。

## Skills の採用方針

[配布対象](distribution/manifest.json)は現在31件。自作24件（Windows から取り込んだ21件と、追加した `design-review`、`issue-driven-development`、`skill-evaluation`）と [Cloudflare の7件](#cloudflare-の-skills)を管理する。

| 依頼 | 共通リポジトリで管理する Skill |
| --- | --- |
| Skills や共通手順の変更で実装漏れ・過剰な停止・手戻りが減るか、同じ課題で比較したい | [skill-evaluation](skills/skill-evaluation/SKILL.md) |
| Issue に要求をまとめたい。指定の Issue から着手・再開し、成果や保留を判断したい | [issue-driven-development](skills/issue-driven-development/SKILL.md) |
| 現状コードを点検したい。リポジトリ全体、または指定したパッケージ・機能に問題があるか知りたい | [repo-risk-audit](skills/repo-risk-audit/SKILL.md) |
| 壁打ち・実装前・修正方針の検討で、具体案の弱点や撤回条件、代替案を確かめたい | [design-review](skills/design-review/SKILL.md) |
| 未テストの振る舞いを固定したい。失敗条件や境界値のテストを追加したい | [test-coverage-improvement](skills/test-coverage-improvement/SKILL.md) |
| 公開 API・設定・保存形式の変更がどこに影響するか調べたい、または利用する側まで含めて変更したい | [shared-contract-change](skills/shared-contract-change/SKILL.md) |

これまで `codebase-risk-scan` を指定していた限定監査も、対象を指定して `repo-risk-audit` を使う。具体的な症状の原因調査には `bug-investigation`、現在の差分の読み取り専用レビューには `strict-diff-review` を使う。直前の差分で手動・自動の片側に修正漏れがあれば `post-implementation-impact-recovery`、実装中や指摘への対応中も含め動作を保つ構造整理には `post-implementation-refactor` を使う。

[2026年11月に指示を見直した自作18件](https://github.com/susugadx/codex-harness/commit/f091f8ccccce60fe57cb7b0bea7866041d84060b)のうち、Go 向け4件（型の契約、共有状態、並行処理、パッケージ分割）、TypeScript、Next.js、Prisma、Rust/Tauri 向けの計8件は、案件の技術構成に応じて選ぶ。`goal-plan-author` は Codex Goal に渡す長い計画書を作る場合の選択肢とする。

ここにある `skills/` は原本の置き場。特定の案件で使う Skill の配置先は、その案件の `.agents/skills/`。[Codex が Skills を読み込む場所](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

Windows への配布は PowerShell で管理対象の差分を確認し、手編集との競合や復元を試してから実案件に適用する。Codex Security はセキュリティ境界に触れる差分のレビューから試す。

### Cloudflare の Skills

Windows で使用中の版に合わせ、以下の7件を参照資料とともに収録した。取得元は Cloudflare 公式リポジトリのコミット `60147cbb773649eadca89cee92b4e0caf02234b4`。[公式の固定版](https://github.com/cloudflare/skills/tree/60147cbb773649eadca89cee92b4e0caf02234b4)・[同梱ライセンス（Apache-2.0）](licenses/cloudflare-skills.txt)

| 用途 | Skill |
| --- | --- |
| Cloudflare 製品の選定と実装 | [cloudflare](skills/cloudflare/SKILL.md) |
| Workers 上で動くエージェントの開発 | [agents-sdk](skills/agents-sdk/SKILL.md) |
| メールの送信・受信 | [cloudflare-email-service](skills/cloudflare-email-service/SKILL.md) |
| Durable Objects による状態管理 | [durable-objects](skills/durable-objects/SKILL.md) |
| 分離環境でのコード実行 | [sandbox-sdk](skills/sandbox-sdk/SKILL.md) |
| Workers の実装とレビュー | [workers-best-practices](skills/workers-best-practices/SKILL.md) |
| Workers のローカル開発とデプロイ | [wrangler](skills/wrangler/SKILL.md) |

`web-perf` と凍結中の製品専用 Skills は共通配布の対象外とする。Web 画面の表示や操作はブラウザーで確認できる。読み込み時の性能を手動で測るには Chrome DevTools の Performance パネルを使う。[Chrome の公式ガイド](https://developer.chrome.com/docs/devtools/performance/overview)
