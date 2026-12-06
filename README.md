# codex-harness

複数の開発プロジェクトや技術調査などで使う Codex の作業ルール、Skills、レビュー手順を管理する。

## 日常版を使う

案件の Codex からこのリポジトリを読める場合、次のように依頼する。リンク先の相対パスはハーネスのルートを基準にする。

> この案件のルールを優先し、〈ハーネスの絶対パス〉の AGENTS.md の日常手順で〈依頼内容と受け入れ条件〉を進めてください。通常のサブエージェントへの委任、実装、検査、修正を許可します。結果は最後にまとめ、commit・push・配布は保留してください。

[親の手順](AGENTS.md) と既存29 Skillsを使い、担当の起動と結果回収は親 Codex が行う。個人設定の更新、別アカウント、別 CLI は不要。役割定義を自動発見できない場合も親が指示を渡せる。これは通常の委任であり、担当の実効権限の隔離は保証しない。

### 親が使う記録と終了判定

[実行例と異常系](tests/work.test.mjs) を参照。Node.js 22 からハーネスの scripts/lib を import する。Windows の Git は標準の Program Files 配下を使用する。

- 親専用の Git 外の絶対パスで updateLedger を使い、初回だけ newWork を呼ぶ。reserve で一意の試行 id、担当 agent、役 role、仕事の単位 task、完了済みの依存試行 dependsOn を渡す。編集する場合は必ず checkout と writes を宣言する。実際の起動は予約後に行い、回収後に settle する。再試行では元の task を維持し、変更根拠の SHA-256 を progress に渡す。
- 親が targetIdentity で算出した targetId を QA・レビューの予約と依頼に含める。応答と起動履歴を照合してから verified と readOk を判定する。finish に必須テスト名、実測結果、担当の証拠、未解決事項を渡す。記録自体は権限を強制しない。終了直前に対象が変わったら取り直す。
- 台帳のロックが残ったときは所有プロセスの終了と台帳の状態を確認する。回収不能のまま別の試行を始めない。振り返りには retrospective を使用する。

### 一時配布と復元の確認

PowerShell 7.4 以上でこのリポジトリのルートから実行する。個人環境へは適用しない。対象は既存の規約原本、Skills、2役で、親の進行手順は上記の参照で使う。

```powershell
$base = if ($IsWindows) { Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp' } else { '/tmp' }
$path = Join-Path $base ('harness-' + [guid]::NewGuid())
$dest = if ($IsWindows) { (New-Item -Path $path -ItemType Directory -ErrorAction Stop).FullName } else {
    [IO.Directory]::CreateDirectory($path, [IO.UnixFileMode]448).FullName
}
$sync = @('-NoProfile','-File','scripts/Sync-Harness.ps1','-DestinationRoot',$dest)
$plan = pwsh @sync -Mode Plan | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$plan.planDigest) { throw '計画を確認してください' }
pwsh @sync -Mode Apply -ExpectedPlanDigest $plan.planDigest
if ($LASTEXITCODE -ne 0) { throw '適用結果を確認してください' }
pwsh @sync -Mode Verify
if ($LASTEXITCODE -ne 0) { throw '差分とバックアップを確認してください' }
pwsh @sync -Mode Restore
if ($LASTEXITCODE -ne 0) { throw '競合を確認し、手編集を保持してください' }
```

`PendingRecovery` が出た場合は書き込みを中止する。同じ配布先で `$pending = pwsh @sync -Mode Plan | ConvertFrom-Json` を実行し、中断した処理と全ファイルが今回の管理対象であると確認した場合に限り、`pwsh @sync -Mode Recover -Scope All -ExpectedPlanDigest $pending.planDigest` を実行する。成功後は同じ配布先で Plan から再確認する。手編集があれば復旧を強行しない。

復元は直近の適用範囲が対象。バックアップと中断時の一時ファイルが残る場合がある。検査条件は [CI](.github/workflows/harness-checks.yml)、制約は [SECURITY.md](SECURITY.md) を参照。
## 管理範囲

| 管理先 | 置くもの |
| --- | --- |
| このリポジトリ | 共通の作業・開発原則、Windows 用の個人ルール原本、再利用する Skills、独立レビュー役の定義、架空のコードを使った検証ケース |
| 各プロジェクト | テスト・ビルドコマンド、設計上の制約、プロジェクト固有の Skills、ブランチ・PR の運用 |
| 各端末 | 認証情報、信頼済みパス、MCP の接続・承認状態、個人の設定、開発環境の詳細な棚卸し |

## 個人ルールの原本と適用先

[policy/windows/AGENTS.md](policy/windows/AGENTS.md) が、このリポジトリで管理する Windows 用の個人ルールの原本。Windows では Codex のホームに置いた個人用 `AGENTS.md` が作業時に使われる。ルールを改訂したときは、原本と配置済みのファイルの内容を照合する。

Codex Cloud で必要な案件固有の手順や制約は、各プロジェクトの `AGENTS.md` で管理する。共通ルールを Cloud の作業にも適用する場合は、案件の `AGENTS.md` や作業の指示に必要な内容を反映する。

## 開発とレビュー

- バグ修正では失敗を示すテストを用意し、挙動を決めている箇所で直す。共有契約を変えるときは、その値を使う表示・実行や手動・自動の経路を確認する。
- 挙動を保つリファクタリングは、変更前後に同じテストを走らせて確かめる。
- 独立レビューは読み取り専用のセッションで行う。差分と呼び出し元を調べ、失敗する条件と根拠を実装担当へ返す。
- commit と push は、それぞれ明示的に依頼されたときだけ行う。この規則は作業環境で有効な個人または案件の `AGENTS.md` に置く。

## Skills の採用方針

Windows から取り込んだ自作21件と、設計レビュー用に追加した `design-review` の原本を管理する。

| 依頼 | 共通リポジトリで管理する Skill |
| --- | --- |
| 現状コードを点検したい。リポジトリ全体、または指定したパッケージ・機能に問題があるか知りたい | [repo-risk-audit](skills/repo-risk-audit/SKILL.md) |
| 「この案で困る場面ある？」など、壁打ち途中や実装前に設計の弱点と代替案を確かめたい | [design-review](skills/design-review/SKILL.md) |
| 未テストの振る舞いを固定したい。失敗条件や境界値のテストを追加したい | [test-coverage-improvement](skills/test-coverage-improvement/SKILL.md) |
| 公開 API・設定・保存形式の変更がどこに影響するか調べたい、または利用する側まで含めて変更したい | [shared-contract-change](skills/shared-contract-change/SKILL.md) |

これまで `codebase-risk-scan` を指定していた限定監査も、対象を指定して `repo-risk-audit` を使う。具体的な症状の原因調査には `bug-investigation`、現在の差分の読み取り専用レビューには `strict-diff-review` を使う。直前の差分で手動・自動の片側に修正漏れがあれば `post-implementation-impact-recovery`、動作を保った実装後の整理には `post-implementation-refactor` を使う。

今回見直した18件のうち、Go 向け4件（型の契約、共有状態、並行処理、パッケージ分割）、TypeScript、Next.js、Prisma、Rust/Tauri 向けの計8件は、案件の技術構成に応じて選ぶ。`goal-plan-author` は Codex Goal に渡す長い計画書を作る場合の選択肢とする。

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
