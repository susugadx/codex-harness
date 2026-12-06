#Requires -Version 7.4
# 旧配置とは別の短い起動先。親の検証が成功した場合だけ本人用の入口を新規作成する。
[CmdletBinding()]
param([Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedCliSha256,[switch]$RefreshBeforeLogin,[switch]$ProbeDiagnostic)
$ErrorActionPreference='Stop'
$root='C:\ProgramData\CHL'
$base='C:\ProgramData\CodexHarnessLab\mxc'
if (!$IsWindows -or ($ProbeDiagnostic -and $RefreshBeforeLogin) -or ((Test-Path -LiteralPath $root) -ne ($RefreshBeforeLogin -or $ProbeDiagnostic))) { throw '既存の入口は上書きしません。' }
. "$PSScriptRoot\Trial-Access.ps1"
$pwsh=Resolve-TrialPowerShell
$receiptHash=(Get-FileHash -LiteralPath "$base\receipt.json").Hash
$requestHash=(Get-FileHash -LiteralPath "$base\request.json").Hash
$summary=& $pwsh -NoLogo -NonInteractive -NoProfile -File "$PSScriptRoot\Standard-UserTrial.ps1" -Mode Collect -MxcRevision -ExpectedCliSha256 $ExpectedCliSha256
if ($LASTEXITCODE -ne 0 -or !($summary | ConvertFrom-Json).ok) { throw '隔離が未確認です。' }
if (($summary | ConvertFrom-Json).launchVerified -ne $true) { throw '正式試験には親が照合した runas の起動証跡が必要です。' }
$q=Get-Content -LiteralPath "$base\request.json" -Raw|ConvertFrom-Json
if ($q.pwsh -ne $pwsh -or $q.hashes.pwsh -ne (Get-FileHash -LiteralPath $pwsh).Hash -or
    $receiptHash -ne (Get-FileHash -LiteralPath "$base\receipt.json").Hash -or
    $requestHash -ne (Get-FileHash -LiteralPath "$base\request.json").Hash) { throw '依頼または受領が変更されました。' }
if ($ProbeDiagnostic) {
    $who=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl=Get-Acl -LiteralPath $root
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $who -or
        (Get-Item -LiteralPath $root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint -or
        $q.node -ne 'C:\Program Files\nodejs\node.exe' -or (Get-FileHash -LiteralPath $q.node).Hash -ne $q.hashes.node -or
        $env:NODE_OPTIONS -or $env:NODE_PATH) { throw '診断先または実行元を確認できません。' }
    $formal=& $q.node "$PSScriptRoot\collect-formal.mjs" | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $formal.diagnosticEligible -ne $true) { throw '補足診断の対象ではありません。' }
    Publish-ProbeDiagnostic $root $pwsh ([Security.Principal.SecurityIdentifier]::new($q.runner))
    return
}
# 受領枠を排他取得し、ログイン開始と更新が重ならないようにする。
$lock=$null
try {
    if ($RefreshBeforeLogin) {
        $folder=Get-Item -LiteralPath $root -Force
        if (!$folder.PSIsContainer -or $folder.FullName -cne $root -or !$folder.Exists -or
            !(Get-Acl -LiteralPath $root).AreAccessRulesProtected -or (Get-Item -LiteralPath "$root\receipt.json").Length -ne 0) {
            throw '既存の試行を保持します。'
        }
        $expected=@{'Start-FormalTrial.ps1'='7E1F67C2E905B0E1EA50593EF6F5C2F7CCA07EA4FC78E4CD9E6B9F37544EF9E5';
            'go.cmd'='7E580FEBD72F37C8D6A187E3E85B7E55DFABD770F146A3C35EB76B8BCF319D91';
            'grant.json'='B43897663039610C61C8AFAC0476EA155785C8464F3ABAC3A58D467D2E23082B'}
        $lock=[IO.File]::Open("$root\receipt.json",'Open','Read','None')
        if ($lock.Length -or (Test-Path -LiteralPath "$root\startup.txt")) { throw '起動済みの入口を保持します。' }
        $items=@(Get-ChildItem -LiteralPath $root -Force)
        $stages=@($items | Where-Object { $_.PSIsContainer -and $_.Name -cmatch '^refresh-[0-9a-f]{32}$' })
        if ($items.Count -ne 4+$stages.Count) { throw '追加のファイルを検出しました。' }
        foreach ($it in (@($folder)+$items)) {
            if ($it.LinkType -or $it.Attributes -band [IO.FileAttributes]::ReparsePoint -or
                (Get-Acl -LiteralPath $it.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $q.personal) { throw '配置状態が不一致です。' }
        }
        foreach ($staged in $stages) { Undo-FormalRefresh $root $staged.FullName $expected }
        foreach ($it in $items) {
            if (!$it.PSIsContainer -and $it.Name -ne 'receipt.json' -and
                $expected[$it.Name] -cne (Get-FileHash -LiteralPath $it.FullName).Hash) { throw '以前の入口は変更されています。' }
        }
        $before=Get-Content -LiteralPath "$root\grant.json" -Raw|ConvertFrom-Json
        if ($before.id -cne $q.id -or $before.digest -cne $q.digest -or $before.request -ne $requestHash -or $before.receipt -ne $receiptHash) {
            throw '検査対象が変化しています。'
        }
        $stage=Join-Path $root ('refresh-'+[guid]::NewGuid().ToString('N'))
        [void](New-Item -Path $stage -ItemType Directory)
    } else {
        $folder=New-PrivateTrialDirectory $root
        $stage=$root
    }
    $enc=[Text.UTF8Encoding]::new($false)
    function Save([string]$name,[string]$text) {
        $file=[IO.File]::Open((Join-Path $stage $name),'CreateNew','Write','None')
        try { $bytes=$enc.GetBytes($text);$file.Write($bytes,0,$bytes.Length);$file.Flush($true) } finally { $file.Dispose() }
    }
    [IO.File]::Copy("$PSScriptRoot\Start-FormalTrial.ps1","$stage\Start-FormalTrial.ps1",$false)
    $scriptHash=(Get-FileHash -LiteralPath "$PSScriptRoot\Start-FormalTrial.ps1").Hash
    if ($scriptHash -ne (Get-FileHash -LiteralPath "$stage\Start-FormalTrial.ps1").Hash) { throw '配置した起動ファイルが異なります。' }
    $grant=[ordered]@{id=$q.id;digest=$q.digest;run='ac01';nonce=[guid]::NewGuid().ToString('N');request=$requestHash;receipt=$receiptHash;script=$scriptHash}
    if ($RefreshBeforeLogin) { $grant.nonce=$before.nonce } else { Save 'receipt.json' '' }
    Save "grant.json" ($grant|ConvertTo-Json -Compress)
    Save 'startup.txt' ''
    $runner=[Security.Principal.SecurityIdentifier]::new($q.runner)
    $slot=Get-Item -LiteralPath "$stage\startup.txt"
    $acl=[IO.FileSystemAclExtensions]::GetAccessControl($slot,[Security.AccessControl.AccessControlSections]::Access)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($runner,'Write','Allow'))
    [IO.FileSystemAclExtensions]::SetAccessControl($slot,$acl)
    $cmd=@('@echo off',"cd /d `"$root`" || exit /b 2",'>>startup.txt echo cmd',
        "`"$pwsh`" -NoLogo -NoProfile -File `"$root\Start-FormalTrial.ps1`"",
        'if errorlevel 1 (echo failed>>startup.txt) else (echo finished>>startup.txt)',
        'echo You can switch back to your original Windows account with Win+L.','pause') -join "`r`n"
    Save "go.cmd" ($cmd+"`r`n")
    if ($RefreshBeforeLogin) {
        Install-FormalRefresh $root $stage $expected
    } else { Grant-TrialAccess $folder $runner }
    [pscustomobject]@{ready=$true;run=$grant.run;command="$root\go.cmd";receipt="$root\receipt.json"}
} finally { if ($lock) { $lock.Dispose() } }
