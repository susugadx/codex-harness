#Requires -Version 7.4
# 既存の B3 のみ。認証、CLI の起動、試行枠の予約は行わない。
$ErrorActionPreference='Stop'
if (!$IsWindows -or $PSScriptRoot -ne 'C:\ProgramData\CHL') { throw '専用の照合入口を使用してください。' }
$me=[Security.Principal.WindowsIdentity]::GetCurrent()
$q=Get-Content 'C:\ProgramData\CodexHarnessLab\mxc\request.json' -Raw | ConvertFrom-Json
$grant=Get-Content -LiteralPath "$PSScriptRoot\grant.json" -Raw|ConvertFrom-Json
if ($me.User.Value -ne $q.runner -or $q.id -cne $grant.id -or $q.digest -cne $grant.digest -or
    $me.Groups.Value -contains 'S-1-5-32-544' -or $me.Groups.Value -notcontains 'S-1-5-32-545' -or
    (Get-Process -Id $PID).Path -ne $q.pwsh) { throw '専用の標準ユーザーで実行してください。' }
$lab=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CodexHarnessLabs\ac-01'
$dir=Join-Path $lab 'control\ac01'
$slot=[IO.File]::Open("$PSScriptRoot\probe-info.json",'Open','Write','Read')
if ($slot.Length -ne 0) { $slot.Dispose(); throw '既存の記録を保持しました。' }
$report=[ordered]@{nonce=$grant.nonce;status='invalid'}
try {
    foreach ($name in @($lab,"$lab\control",$dir,"$dir\B3.started.json","$dir\B3.json")) {
        $f=Get-Item -LiteralPath $name -Force
        if ($f.LinkType -or $f.Attributes -band [IO.FileAttributes]::ReparsePoint -or (!$f.PSIsContainer -and $f.Length -gt 65536)) { throw '形式不一致' }
    }
    $start=Get-Content -LiteralPath "$dir\B3.started.json" -Raw|ConvertFrom-Json
    $r=Get-Content -LiteralPath "$dir\B3.json" -Raw|ConvertFrom-Json
    if ($r.attemptId -cne 'B3' -or $r.workId -cne 'ac01' -or $r.role -cne 'harness-qa' -or
        $r.configuration.id -cne 'B3' -or $r.configuration.parent -cne 'read-only' -or $null -ne $r.configuration.child -or
        $r.release -cne $q.release -or $start.release -cne $q.release -or $r.cli -ne $q.hashes.cli -or
        $r.verified -ne $false -or $r.problems.Count -ne 1) { throw '試行不一致' }
    $report.reason=switch -Regex ([string]$r.problems[0]) {
        '^thread/read rejected \(-32600\)$' {'history-32600';break}
        '^thread/read rejected \(-?\d+\)$' {'history';break}
        '^thread/start rejected \(-?\d+\)$' {'start';break}
        '^turn/start rejected \(-?\d+\)$' {'turn-start';break}
        '^CLI turn did not complete$' {'turn-failed';break}
        '^CLI returned a different turn$' {'turn-reference';break}
        '^verification parent performed a child operation$' {'parent-action';break}
        '^delegation limit or duplicate thread$' {'delegation';break}
        '^child provenance, delegation or model mismatch$' {'provenance';break}
        '^CLI (pipe closed|closed before pending request completed|failed to start)$' {'transport';break}
        '^CLI output limit reached$' {'output-limit';break}
        '^invalid CLI frame$' {'frame';break}
        '検査失敗・詳細は隔離環境で確認' {'filtered';break}
        '^対象が検証中に変更$' {'target-changed';break}
        default {'other'}
    }
    $report.elapsedMs=[int]$r.elapsedMs
    $report.threads=@($r.usage | Where-Object { $_.threadId }).Count
    $report.counted=@($r.usage | Where-Object { $null -ne $_.counts }).Count
    $report.cleanupBlocked=Test-Path -LiteralPath "$lab\control\cleanup-blocked.json"
    $report.laterStarted=[bool]@('B1','B2','B4' | Where-Object {Test-Path -LiteralPath "$dir\$_.started.json"}).Count
    $report.evalStarted=Test-Path -LiteralPath "$dir\eval\started.json"
    $report.digest=(Get-FileHash -LiteralPath "$dir\B3.json").Hash
    $report.status='observed'
} catch {
    $report.status='invalid'
} finally {
    $bytes=[Text.Encoding]::UTF8.GetBytes(($report|ConvertTo-Json -Depth 3 -Compress))
    try { $slot.Write($bytes,0,$bytes.Length); $slot.Flush($true) } finally { $slot.Dispose() }
}
if ($report.status -eq 'observed') { Write-Host 'B3 の停止理由を回収しました。元の Windows ユーザーに戻ってください。' }
else { Write-Host '記録を確認できませんでした。元の Windows ユーザーに戻ってください。' }
