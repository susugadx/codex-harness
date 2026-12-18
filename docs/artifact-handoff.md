# 成果物の保存と CTO への引き継ぎ

[保存と登録の安全条件](../SECURITY.md#成果物の保存と登録)を確認する。案件の既存資料は Bridge の M2 で参照できるか確認し、その参照を [仕事記録](../templates/work-item.md) に残す。新しく作る公開用の引き継ぎ文、報告、調査結果は、親が仕事・試行に結び付け、本人の承認範囲で保存・登録する。

## 新しく作った成果物

1. 親は既存の本人専用台帳を使う。[編集予約](work.md#編集前の予約と回収)を兼ねる場合は親の `reserveEdit` に最初から生成元 Worktree の Git ルートの絶対パスを `artifactWorktree` に渡す。Git 外への保存だけなら、空き枠と未使用の task を確認して `reserve(work, { id: 'report-1', task: 'publish', role: 'parent', agent: 'lead', artifactWorktree: process.cwd() })` と生成元の Git ルートで指定できる。編集試行と並行しても writes を持たず、編集の根拠には使えない。台帳は生成元 Worktree と重ならない本人専用ディレクトリに置く。同じパスで Worktree を作り直した場合は、新しい実体を予約した試行を使う。
2. 親は新規生成した本文を確認し、本人が承認した案件・種別、指定した信頼済みの Bridge 実行ファイルと設定ファイルを使う。登録権限は Bridge の案件別所有者設定 `artifact_root` と `artifact_kinds` で決まる。
3. 配布で固定したコミットのクリーンなチェックアウトから、[入口](../scripts/artifact-handoff.mjs) と、`scripts/lib/work.mjs`、`scripts/lib/target.mjs` を含むすべての直接・間接の依存ファイルを同じコミットの Git 原本と照合する。生成元の Git ルートで Node.js 26 LTS または 22 と PowerShell 7.4 以上を使う。以下の `$harness` は固定チェックアウト、`$ledger` は既存台帳ディレクトリ、`$draft` は作成した公開用本文、`$bridgeExe`、`$bridgeConfig`、`$projectId` は所有者指定値。

```powershell
function Invoke-ArtifactSave {
    param([string] $EntryPoint, [string] $Text, [string[]] $Options)
    $ErrorActionPreference = 'Stop'
    $result = [pscustomobject]@{ ExitCode = 1; CliExitCode = $null; TransportFailed = $false; Reason = $null }
    $process = $null
    try {
        $utf8 = [Text.UTF8Encoding]::new($false, $true)
        try { $bytes = $utf8.GetBytes($Text) }
        catch { $result.Reason = 'invalid_utf16'; return $result }
        if ($bytes.Length -gt 32KB) { $result.Reason = 'text_too_large'; return $result }
        $sha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
        $nodeExe = (Get-Command node -CommandType Application | Select-Object -First 1).Source
        $start = [Diagnostics.ProcessStartInfo]::new($nodeExe)
        $start.UseShellExecute = $false
        $start.WorkingDirectory = (Get-Location).Path
        $start.RedirectStandardInput = $true
        $start.StandardInputEncoding = $utf8
        foreach ($arg in (@($EntryPoint, 'save') + $Options + @('--sha256', $sha))) {
            $start.ArgumentList.Add($arg)
        }
        $process = [Diagnostics.Process]::Start($start)
        try {
            $stdin = $process.StandardInput.BaseStream
            try { $stdin.Write($bytes, 0, $bytes.Length) }
            finally { $stdin.Dispose() }
        }
        catch { $result.TransportFailed = $true }
        $process.WaitForExit()
        $result.CliExitCode = $process.ExitCode
        if (!$result.TransportFailed -or $result.CliExitCode -ne 0) {
            $result.ExitCode = $result.CliExitCode
        }
    }
    catch { $result.Reason = 'process_failed' }
    finally { if ($null -ne $process) { $process.Dispose() } }
    $result
}

$handoff = Join-Path $harness 'scripts/artifact-handoff.mjs'
$saveOptions = @('--ledger', $ledger, '--work', 'sample-work', '--attempt', 'report-1',
    '--kind', 'handoff', '--format', 'md', '--project', $projectId,
    '--bridge-exe', $bridgeExe, '--bridge-config', $bridgeConfig)
$handoffResult = Invoke-ArtifactSave -EntryPoint $handoff -Text $draft -Options $saveOptions
```

この関数は呼び出しごとに本文を厳密な UTF-8 に変換し、そのバイト列から SHA-256 を計算して `--sha256` に渡す。不正な UTF-16 や上限を超える本文の場合は CLI の起動前に結果を返す。標準入力に直接書き込み、本文の末尾に改行を追加しない。CLI は EOF まで受信したバイト列を送信側の SHA-256 と照合し、一致した本文だけを保存・登録に使う。登録を指定する `save` では `--sha256` が必須。ローカル保存だけの場合は `--project`、`--bridge-exe`、`--bridge-config` の3つを省略でき、`--sha256` を指定した場合は同じ照合を行う。

`$handoffResult.ExitCode` は呼び出し全体の結果、`CliExitCode` は今回の CLI 終了値。CLI が起動しなかった場合は `CliExitCode` が空で、`Reason` に理由を示す。`TransportFailed` は入力転送の失敗を示す。転送が失敗して CLI が `0` を返した場合でも、呼び出し全体は終了値 `1` になる。

Markdown には `--format md`、テキストには `--format txt` を指定する。上限は 32 KiB。空や空白だけの本文、不正な UTF-8、タブ・改行・復帰以外の C0 制御文字および DEL・C1 制御文字は非テキストとして拒否する。Unicode の書式文字を含む本文の公開可否は Bridge が判断し、拒否された場合も保存ファイルは残る。

出力 JSON の `local.file` と `local.sha256` が保存位置と版を示す。`registration.status` は `registered`、`failed`、`not_requested` のいずれか。`registered` の `project_id` と `artifact_id` は CTO が取得するときの参照先になる。親は仕事記録と完了報告にこの参照と結果を残す。`failed` の `publication` は、CLI 未起動の `not_attempted`、明示拒否の `rejected`、公開有無を確認できない `unconfirmed` を区別する。

| 終了値 | 結果 |
| --- | --- |
| `0` | 保存済み。登録指定がある場合は登録済み。 |
| `2` | 保存済みで登録確認に失敗。`registration.reason` と `publication` を記録し、条件復旧後に再試行できる。 |
| `1` | 入力・保存・再試行対象の確認に失敗。エラーから原因を確認する。 |

`unconfirmed` では、Bridge が保存を確定してからタイムアウトや応答の取得失敗が起きた可能性がある。同じ条件の `retry`、または所有者の既存の一覧・取得結果で照合し、その根拠を仕事記録に残すまでは公開有無を未確認とする。未確認のまま再試行を中止した場合は、中止と公開有無の未確認を記録する。撤回には所有者側での確認と既存の撤回手順が必要になる。

終了値 `2` で再試行する場合は、登録が終結するか再試行を取りやめる判断を仕事記録に残すまで、生成元 Worktree の整理を保留する。再試行では生成元 Worktree、仕事・試行 ID、種別、形式、案件 ID、所有者指定の Bridge の実行ファイルと設定ファイルの絶対パスを揃える。保存領域を特定する際は絶対パスを字句的に正規化し、大文字・小文字を含めて指定時の綴りに固定する。登録時は同じ綴りを指定する。設定が未作成だった場合や同じ場所で設定・実行ファイルを更新した場合も、この指定で再試行できる。`local.sha256` が分かる場合は、`$savedSha256` に渡して版を指定する。

```powershell
node $handoff retry --ledger $ledger --work sample-work --attempt report-1 `
  --kind handoff --format md --project $projectId --bridge-exe $bridgeExe --bridge-config $bridgeConfig `
  --sha256 $savedSha256
```

確定直後の中断などで `local.sha256` を受け取れなかった場合は `--sha256` を省略できる。指定した仕事・試行・種別・形式・登録先の保存領域だけを調べ、SHA-256 を名前に持つ版候補がちょうど1件で、本文の検証に通った場合に再試行する。不完全な版も候補の件数に含める。複数の場合は本文を開く前に停止し、`candidate_sha256` に候補の指紋を返す。対象の版を選んで `--sha256` を指定する。保存ファイルの SHA-256 を照合してから同じ本文を渡す。Bridge が先に受理済みの場合は、Bridge が返した同じ成果物 ID を記録する。

`artifact_version_incomplete` は確定先に本文が見つからない状態を表す。元の本文を使える場合、同じ条件で `save` すると空の版ディレクトリを回復できる。本文以外のファイルやリンクがある場合は保持する。

## 過去の資料を検討する

この節の `$handoff` も[新規保存と同じ固定版の入口](#新しく作った成果物)を使う。既存の案件資料は先に M2 の参照を確認する。過去資料の候補調査を本人が希望した場合は、本人指定のディレクトリを使う。以下の例では本人が公開を検討する資料を `C:\CTO-Review\Outputs` に確保している。この場所はリポジトリ・Worktree、Bridge の設定・登録先などの保護された領域と重ならない。続けて、本人が指定した単一ファイルの承認案をローカルで作れる。

```powershell
$knownOutputs = 'C:\CTO-Review\Outputs'
node $handoff candidates --root $knownOutputs
node $handoff draft-grant --root $knownOutputs --file 'reports/summary.md' `
  --id prior-summary --work sample-work --attempt report-1 --kind handoff
```

候補のルートはリンクのない検証済みローカルディレクトリに限る。ドライブのルート、ホームの実体、その祖先は指定できない。候補抽出は子ディレクトリ最大4階層、1,024 項目、100 候補で打ち切り、`truncated` で知らせる。表示は相対パスとサイズ。明示選択の承認案は SHA-256 で版を固定し、`id`、`file`、`sha256`、`work_id`、`attempt_id`、`kind` を含む。絶対パスを含むため端末内で扱う。本人は本文と案件を確認し、公開を選んだ場合に Bridge の所有者設定 `projects[i].artifacts` に反映できる。

## 参照先を報告する

既存 M2 の参照先、新規に保存したファイル、登録済みの案件と成果物 ID、登録失敗と再試行条件を、該当する仕事記録に残す。利用効果には本人が本文を転記した回数を記録する。この入口では受付結果から参照を引き継ぐため、正常時の本文の手動転記は0回。CTO が取得できたかは実際に確認した結果を記録する。
