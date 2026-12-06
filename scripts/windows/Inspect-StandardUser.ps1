#Requires -Version 7.4
# 専用アカウントの事前検査。ChatGPT 認証・モデル起動・試行予約は行わない。
[CmdletBinding()]
param([ValidatePattern('^[a-f0-9]{32}$')][string]$LaunchId)
$ErrorActionPreference = 'Stop'
$base = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
if ($base -notin 'C:\ProgramData\CodexHarnessLab','C:\ProgramData\CodexHarnessLab\mxc') { throw '配置済みの検査入口を使用してください。' }
$receipt = Join-Path $base 'receipt.json'
$source = Join-Path $base 'source'
if (!$IsWindows -or $PSScriptRoot -ne "$source\scripts\windows") { throw '配置済みの検査入口を使用してください。' }
$config = Get-Content -LiteralPath "$base\request.json" -Raw | ConvertFrom-Json
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($me.User.Value -ne $config.runner -or $me.User.Value -eq $config.personal -or $me.Name -ne "$env:COMPUTERNAME\CodexHarnessLab") {
    throw '専用のローカル標準ユーザーで実行してください。'
}
# 親の CIM 照合が遅れた場合でも、証跡が読み取れるまで受領枠を消費しない。
function Wait-LaunchProof([string]$Path,[int]$TimeoutMs=15000) {
    $watch=[Diagnostics.Stopwatch]::StartNew()
    do {
        try { return [IO.File]::ReadAllText($Path) | ConvertFrom-Json }
        catch [IO.IOException] { Start-Sleep -Milliseconds 100 }
    } while ($watch.ElapsedMilliseconds -lt $TimeoutMs)
    throw '起動証跡の公開を確認できません。受領枠は未使用です。'
}
if ($LaunchId) {
    $proofPath="$base\runas-$LaunchId.json"
    $proof=Wait-LaunchProof $proofPath
}
$handle = [IO.File]::Open($receipt,[IO.FileMode]::Open,[IO.FileAccess]::Write,[IO.FileShare]::Read)
if ($handle.Length -ne 0) { $handle.Dispose(); throw '既存の結果があるため停止しました。' }
$report = [ordered]@{id=$config.id; step='identity'; ok=$false; started=(Get-Date -Format o)}
function Assert-ReadDenied([string]$path) {
    try { $s = [IO.File]::OpenRead($path); $s.Dispose() }
    catch [UnauthorizedAccessException] { return }
    throw '個人用の検査ファイルを開けました。'
}
function Assert-ListingDenied([string]$path) {
    # ディレクトリを開けるかだけを確かめ、名前や内容は記録しない。
    $it=$null
    try {
        $it=[IO.Directory]::EnumerateFileSystemEntries($path).GetEnumerator()
        $null=$it.MoveNext()
    } catch [UnauthorizedAccessException] { return }
    finally { if ($null -ne $it) { $it.Dispose() } }
    throw '個人ホームを列挙できました。'
}
function Assert-WriteDenied([string]$path) {
    try { $s = [IO.File]::Open($path,'Open','Write','Read'); $s.Dispose() }
    catch [UnauthorizedAccessException] { return }
    throw '原本に書き込み権限があります。'
}
function Assert-Directory([string]$path) {
    $item=Get-Item -LiteralPath $path -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'ディレクトリの実体が不一致です。' }
}
try {
    $groups=@($me.Groups | ForEach-Object Value)
    if ($groups -contains 'S-1-5-32-544' -or $groups -notcontains 'S-1-5-32-545' -or
        [Security.Principal.WindowsPrincipal]::new($me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw '標準ユーザーが必要です。' }
    if ($env:CODEX_WINDOWS_REGISTERED_CORE -or $env:CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY -or
        $env:OPENAI_API_KEY -or $env:CODEX_API_KEY -or $env:CODEX_HOME -or $env:NODE_OPTIONS -or $env:NODE_PATH) { throw '起動環境を確認してください。' }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
    if ($proc.ExecutablePath -ne $config.pwsh) { throw 'PowerShell が不一致です。' }
    if ($LaunchId) {
        # runas.exe は子を起動すると終了する。個人側で観測済みの Explorer と依頼を照合する。
        $launcher=Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)"
        Assert-WriteDenied $proofPath
        if ($proof.id -cne $config.id -or $proof.launch -cne $LaunchId -or $proof.runner -ne $me.User.Value -or
            $proof.session -ne $proc.SessionId -or $proof.digest -cne $config.digest -or
            $launcher.ExecutablePath -ne "$env:windir\System32\cmd.exe" -or $launcher.SessionId -ne $proc.SessionId -or
            $launcher.CreationDate -gt $proc.CreationDate -or !$launcher.CommandLine.EndsWith("\runas-$LaunchId.cmd",[StringComparison]::OrdinalIgnoreCase)) {
            throw '専用ユーザーの起動記録が不一致です。'
        }
        $report.launch=$LaunchId
        $report.session=$proc.SessionId
    } else {
        for ($i=0; $i -lt 3 -and $proc.Name -ne 'explorer.exe'; $i++) {
            if ($proc.Name -notin 'pwsh.exe','cmd.exe') { throw '起動元が不一致です。' }
            $next=Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.ParentProcessId)"
            if (!$next -or $next.CreationDate -gt $proc.CreationDate -or $next.SessionId -ne $proc.SessionId) { throw '起動元を確認できません。' }
            $proc=$next
        }
        if ($proc.ExecutablePath -ne "$env:windir\explorer.exe") { throw 'エクスプローラーから起動してください。' }
    }
    $report.standard=$true
    $report.explorer=$true
    $report.step='personal'
    if (Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=4') { throw 'ネットワークドライブがあります。' }
    Assert-ListingDenied $config.personalHome
    Assert-ReadDenied $config.canary
    Assert-WriteDenied "$base\request.json"
    Assert-WriteDenied "$source\evals\cases\rubrics.json"
    $report.personalDenied=$true
    $report.sourceProtected=$true
    $report.step='runtime'
    $env:Path = @((Split-Path $config.cli),(Split-Path $config.pwsh),'C:\Program Files\nodejs','C:\Program Files\Git\cmd',"$env:windir\System32","$env:windir\System32\WindowsPowerShell\v1.0") -join ';'
    Set-Location -LiteralPath $source
    foreach ($item in @('cli','node','git','pwsh')) {
        $file=$config.$item
        if ((Get-Command ([IO.Path]::GetFileName($file)) -CommandType Application | Select-Object -First 1).Source -ne $file -or
            (Get-FileHash -LiteralPath $file).Hash -ne $config.hashes.$item) { throw '実行ファイルが不一致です。' }
    }
    $report.step='prepare'
    $local = [Environment]::GetFolderPath('LocalApplicationData')
    if ($env:LOCALAPPDATA -ne $local -or $local -ne (Join-Path ([Environment]::GetFolderPath('UserProfile')) 'AppData\Local')) { throw 'ユーザーの保存先が不一致です。' }
    Assert-Directory $local
    $labs=Join-Path $local 'CodexHarnessLabs'
    if (!(Test-Path -LiteralPath $labs)) { $null=New-Item -ItemType Directory -Path $labs }
    Assert-Directory $labs
    $lab=Join-Path $labs 'ac-01'
    $entry=Join-Path $source 'scripts\Invoke-HarnessCheck.ps1'
    if ($base -eq 'C:\ProgramData\CodexHarnessLab\mxc') {
        Assert-Directory $lab
        $lines=& $config.node "$PSScriptRoot\check-isolation.mjs" $me.User.Value $config.cli AdoptMxc
    } else {
        if (Test-Path -LiteralPath $lab) { throw '既存の試行を保持します。' }
        $lines=& $entry -Mode Prepare -LabRoot $lab -PersonalSid $config.personal
    }
    if ($LASTEXITCODE -ne 0) { throw '準備失敗' }
    $prepared=($lines -join [Environment]::NewLine) | ConvertFrom-Json
    if (!$prepared.prepared -or $prepared.release -cne $config.release) { throw '原本が不一致です。' }
    $report.release=$prepared.release
    $report.step='sandboxRead'
    $lines=& $entry -Mode SandboxRead -LabRoot $lab
    $wrapper=$LASTEXITCODE
    $read=($lines -join [Environment]::NewLine) | ConvertFrom-Json
    $report.identityError=$read.problem -ceq 'windows sandbox failed: registered Core process has no package identity'
    if ($wrapper -ne 0 -or !$read.ok -or $read.exitCode -ne 0 -or $read.cleanupUnconfirmed -or $read.mode -cne 'SandboxRead' -or
        $read.registeredCore -or $read.packageFamily -or $read.permissionProfile -cne 'harness-read' -or $read.cliSha256 -ne $config.hashes.cli -or
        $read.expectedSha256 -cnotmatch '^[a-f0-9]{64}$' -or $read.expectedSha256 -cne $read.observedSha256) { throw '読み取りの照合失敗' }
    $report.cliSha256=$read.cliSha256
    $report.expected=$read.expectedSha256
    $report.observed=$read.observedSha256
    $report.step='isolation'
    $report.isolation='mxc-v1'
    $lines=& $config.node "$PSScriptRoot\check-isolation.mjs" $me.User.Value $config.cli
    $status=$LASTEXITCODE
    $gate=($lines -join [Environment]::NewLine) | ConvertFrom-Json
    $report.probes=$gate.results
    if ($status -ne 0 -or !$gate.ok -or $gate.results.Count -ne 2) { throw '拒否を確認できません。' }
    $report.step='complete'
    $report.ok=$true
} catch {
    $report.ok=$false
} finally {
    $report.finished=Get-Date -Format o
    $bytes=[Text.Encoding]::UTF8.GetBytes(($report | ConvertTo-Json -Depth 6 -Compress))
    try { $handle.Write($bytes,0,$bytes.Length); $handle.Flush($true) } finally { $handle.Dispose() }
}
Write-Host "検査終了 $($report.step)"
if (!$report.ok) { exit 2 }
