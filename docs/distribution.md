# 配布と復元

[信頼条件](../SECURITY.md#一時配布の信頼条件)を先に確認する。一時配布は専用の空の領域だけで行う。main 統合後も[正式配布](#windows-個人環境への正式配布)には別途本人の承認が必要。Sync-Harness を個人環境に直接適用しない。

## 一時配布と復元の確認

PowerShell 7.4 以上でこのリポジトリのルートから実行する。個人環境へは適用しない。対象は既存の規約原本、Skills、5役で、親の[進行手順](../AGENTS.md)は固定版を参照する。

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

復元は直近の適用範囲が対象。バックアップと中断時の一時ファイルが残る場合がある。検査条件は [CI](../.github/workflows/harness-checks.yml)、制約は [SECURITY.md](../SECURITY.md) を参照。

## Windows 個人環境への正式配布

1. 本人の配布承認後、デスクトップの `開発\共通基盤\codex-harness` で main を安全に同期する。配布元はレビュー・CI 済みの PR と同じツリーの統合 SHA に固定する。現在ブランチが main、HEAD がその SHA、ステージ済み・未ステージ・未追跡がないことを処理前後に確認する。配布とコミット対応の Git 照合にはすべて `git --no-replace-objects` を使う。実行前に Sync-Harness.ps1、読み込む HarnessDistribution.*.ps1、manifest と全配布原本の実バイトを固定 SHA の Git blob と照合する（テキストの CRLF と LF のみ同一視）。不一致・リンク・未確認のまま実行しない。上記の新しい一時領域で Verify まで進め、出力をそのコミットの原本と改行差を除いて照合する。Sync-Harness の宛先制限は維持する。
2. 書き込み前に、規約・役・モデル設定・配布 SHA の `~/.codex` と Skills の `~/.agents/skills` の両方が本人の承認した配置先であることを個別に照合する。実効 Codex ホーム（`CODEX_HOME`、未設定なら `~/.codex`）も前者と一致することを確認する。別ホーム、優先される AGENTS.override.md、リンク、照合不能の場合は変更を保留する。一時出力の規約・31 Skills・5役を同じ相対パスでユーザーホームと比較する。配布元の40桁の統合 SHA を `~/.codex/harness-daily.sha` に記録し、規約と同様に差分・復元対象とする。変更対象は旧版と一致する管理ファイルまたは新規ファイルに限る。リンク、手編集、同名の別定義、競合があれば停止する。変更前のバイト列・新規の別、適用前後のハッシュと配布 SHA を Git 外の本人専用領域に保存する。
3. 親モデル設定の変更が承認された場合のみ、個人の `~/.codex/config.toml` のトップレベルで必要な項目だけを差分適用する。通常の配布では本人のモデル・推論強度・速度設定を保持する。下記は本人がこの組み合わせを選んだ場合の新規設定例。選択が不明なら推測で書き換えない。plan_mode_reasoning_effort、review_model、速度設定を含む他のキー、Hooks、MCP、Plugins、認証、権限、無効化設定は保持する。適用・復元とも各ファイルは排他的に開き、同一ハンドルで旧内容の再照合から書き込み・検証まで他の変更や差し替えを防ぐ。新規作成は既存なら失敗させる。排他できない場合や中断・不一致では停止し、記録と実データを確認する。確認済みの規約・Skills・役定義の差分を一時出力から個人側へコピーする。配布 SHA と承認範囲の差分を反映し、全対象を予定したハッシュと照合する。稼働中のセッションは再起動せず、新規チャットで規約の参照、5役の発見、本人の親設定、起動した担当の保存ターンにあるモデル・推論強度とレビュー設定を確認する。

```toml
model = "gpt-6.3-astra"
model_reasoning_effort = "high"
```

各ファイルの変更前に、本人専用の Git 外の復旧記録へ識別情報・変更前後のハッシュ・操作の開始を永続化し、検証後に完了を記す。中断時は再適用を止める。排他を取り直し、記録と元データ・予定データを照合する。途中の書き込みは現状を別途保全し、当該操作の中断と特定できるときだけバックアップから操作前へ戻す。由来不明の差異や手編集は上書きしない。

個人側の通常の復元は適用後ハッシュと一致する対象に限り、保存した旧バイト列に戻し、今回新規のファイルだけ取り除く。差異があれば手編集を保持して停止する。一時領域は上記の Restore で戻す。Cloud の設定は別管理とし、変更があれば旧値も記録する。

## 個別に承認された規約の読込上限の変更

[正式配布の対象](../SECURITY.md)に読込上限は含めない。本人が [Codex の案件規約の自動読込](https://learn.chatgpt.com/docs/agent-configuration/agents-md)を64 KiBにするよう指定したときだけ、配布と分けて個人の `~/.codex/config.toml` のトップレベルに `project_doc_max_bytes = 65536` を設定する。上記と同じ実効ホームの確認、非公開バックアップ、排他、変更記録と復元条件を使い、他の項目を保持する。新規チャットで上限変更前に欠けた末尾の指示まで確認する。会話の長さや別ファイルの参照可否は別に確認する。
