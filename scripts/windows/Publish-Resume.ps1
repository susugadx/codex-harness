#Requires -Version 7.4
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateRange(1,2147483647)][int]$Revision,[Parameter(Mandatory)][ValidatePattern('^[a-z0-9-]{3,64}$')][string]$Reason,[switch]$InspectEval)
$ErrorActionPreference='Stop'
. "$PSScriptRoot\Trial-Access.ps1"
$root='C:\ProgramData\CHL'
$base='C:\ProgramData\CodexHarnessLab\mxc'
$dir="$root\r$Revision"
$who=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if (!$IsWindows -or (Test-Path -LiteralPath $dir) -or (Test-Path "$root\finish.flag")) { throw '既存の配置は保持します。' }
foreach ($p in $root,$base) {
    $acl=Get-Acl -LiteralPath $p
    if ((Get-Item $p).Attributes -band [IO.FileAttributes]::ReparsePoint -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $who -or !$acl.AreAccessRulesProtected) {throw '配置先が不一致です。'}
}
$q=Get-Content "$base\request.json" -Raw|ConvertFrom-Json
$runner=[Security.Principal.SecurityIdentifier]::new($q.runner)
if ($q.personal -ne $who -or (Get-LocalUser -Name CodexHarnessLab).SID.Value -ne $q.runner -or
    $q.hashes.cli -cne '6C6B97A54DB72D435DAD217F7A428ADD2B40318F4CB077409AD1945BD7923541') {throw '固定した実行元と異なります。'}
foreach ($k in 'cli','node','pwsh','git') {
    if ((Get-FileHash $q.$k).Hash -cne $q.hashes.$k) {throw '実行ファイルが変更されています。'}
}
Push-Location "$PSScriptRoot\..\.."
try {
    if (!$InspectEval) { Assert-ResumeTools "$base\source" $PWD.Path }
    $previous=& $q.node .\scripts\windows\collect-formal.mjs | ConvertFrom-Json
    if ($LASTEXITCODE -or $previous.diagnostic.reason -cne 'history-32600' -or $previous.diagnostic.cleanupBlocked -or
        $previous.diagnostic.laterStarted -or $previous.diagnostic.evalStarted) {throw '元の停止記録が不一致です。'}
    $plan=& $q.node .\scripts\windows\standard-payload.mjs Plan | ConvertFrom-Json
    if ($LASTEXITCODE -or !$plan.digest -or $plan.release -eq $q.release) {throw '変更と根拠が必要です。'}
    if ($InspectEval -and $Revision -eq 1) {throw '照合先がありません。'}
    if ($Revision -gt 1) {
        $last=& $q.node .\scripts\windows\collect-resume.mjs ($Revision-1) | ConvertFrom-Json
        if ($LASTEXITCODE -or $last.state -cne 'stopped') {throw '既存の試行の照合が必要です。'}
        if ($InspectEval) {
            $target=$Revision-1
            while ($last.phase -eq 'prepare' -and $target -gt 1) {
                $link=Get-Content "$root\r$target\grant.json" -Raw|ConvertFrom-Json
                if ($link.inspect -cnotmatch '^ac01r[1-9]\d*$' -or $last.details) {throw '未解決の照合先がありません。'}
                $target--
                $last=& $q.node .\scripts\windows\collect-resume.mjs $target | ConvertFrom-Json
                if ($LASTEXITCODE -or $last.state -cne 'stopped') {throw '履歴不一致'}
            }
            if ($last.phase -ne 'Eval' -or !$last.C) {throw '比較記録がありません。'}
        }
        for ($i=1;$i -lt $Revision;$i++) {
            $g=Get-Content "$root\r$i\grant.json" -Raw|ConvertFrom-Json
            if ($g.release -eq $plan.release -or $g.reason -eq $Reason) { throw '既知の失敗を繰り返せません。' }
        }
    }
    # 準備中の ACL や未完成の原本を待機側に見せず、同じ親の中で最終名を公開する。
    $pending=Join-Path $root ('preparing-'+[guid]::NewGuid().ToString('N'))
    $folder=New-PrivateTrialDirectory $pending
    $copy=& $q.node --input-type=module -e 'import {packageTrial} from "./scripts/windows/standard-payload.mjs";console.log(JSON.stringify(packageTrial(process.cwd(),process.argv[1])))' "$pending\source" | ConvertFrom-Json
    if ($LASTEXITCODE -or $copy.digest -cne $plan.digest -or $copy.release -cne $plan.release) {throw '準備中に原本が変わりました。'}
    $desktop="$root\Resume-Desktop.ps1"
    if (!(Test-Path $desktop)) {
        [IO.File]::Copy("$PSScriptRoot\Resume-Desktop.ps1",$desktop,$false)
        $cmd="@echo off`r`ncd /d `"$root`" || exit /b 2`r`n`"$($q.pwsh)`" -NoLogo -NoProfile -NonInteractive -File `"$desktop`"`r`nif errorlevel 1 pause`r`n"
        $file=[IO.File]::Open("$root\r.cmd",'CreateNew','Write','None')
        try {$file.Write([Text.Encoding]::ASCII.GetBytes($cmd));$file.Flush($true)} finally {$file.Dispose()}
    }
    $hash=(Get-FileHash $desktop).Hash
    if ($hash -ne (Get-FileHash "$PSScriptRoot\Resume-Desktop.ps1").Hash) {throw '入口が変わりました。'}
    $grant=[ordered]@{id=$q.id;run="ac01r$Revision";reason=$Reason;prior=$q.release;b3=$previous.diagnostic.digest.ToLowerInvariant()
        request=(Get-FileHash "$base\request.json").Hash;receipt=(Get-FileHash "$base\receipt.json").Hash
        runnerHash=$hash;nonce=[guid]::NewGuid().ToString('N');release=$plan.release;digest=$plan.digest}
    if ($InspectEval) {
        $grant.inspect="ac01r$target"
        $grant.inspectHash=(Get-FileHash "$root\r$target\receipt.json").Hash.ToLowerInvariant()
    }
    [IO.File]::WriteAllText("$pending\grant.json",($grant|ConvertTo-Json -Compress))
    [void](New-Item "$pending\receipt.json" -ItemType File)
    [void](New-Item "$pending\ready" -ItemType File)
    Grant-TrialAccess $folder $runner
    if ((Resolve-Path -LiteralPath $pending).Path -cne $pending -or (Split-Path $pending) -cne $root -or
        (Split-Path $dir) -cne $root -or (Test-Path -LiteralPath $dir)) {throw '公開先が異なります。'}
    Rename-Item -LiteralPath $pending -NewName "r$Revision"
    $plan
} finally { Pop-Location }
