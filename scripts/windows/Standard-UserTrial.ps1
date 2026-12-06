#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Plan','Stage','Launch','Collect')][string]$Mode,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedCliSha256,
    [switch]$MxcRevision
)
$ErrorActionPreference='Stop'
if (!$IsWindows -or ![Environment]::Is64BitProcess -or [Environment]::GetFolderPath('CommonApplicationData') -ne 'C:\ProgramData') {
    throw 'この手順は C:\ProgramData を使う Windows x64 用です。'
}
$original='C:\ProgramData\CodexHarnessLab'
$base=if ($MxcRevision) { "$original\mxc" } else { $original }
$revision=if ($MxcRevision) { 'Mxc' } else { 'First' }
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
. "$PSScriptRoot\Trial-Access.ps1"
$person=[Security.Principal.WindowsIdentity]::GetCurrent()
$owner=$person.User
if ([Security.Principal.WindowsPrincipal]::new($person).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw '個人側の非昇格 PowerShell で実行してください。' }
function Assert-Plain([string]$file) {
    $item=Get-Item -LiteralPath $file -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'リンクを検出しました。' }
}
function Assert-Owner([string]$file) {
    Assert-Plain $file
    $acl=Get-Acl -LiteralPath $file
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value) { throw '配置先の所有者が異なります。' }
}
function Get-TrialUser {
    $u=Get-LocalUser -Name 'CodexHarnessLab'
    if (!$u.Enabled -or !$u.PasswordRequired -or $u.PrincipalSource -ne 'Local' -or $u.SID.Value -eq $owner.Value -or
        $u.SID.Value -notin @(Get-LocalGroupMember -SID 'S-1-5-32-545' | ForEach-Object {$_.SID.Value}) -or
        $u.SID.Value -in @(Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object {$_.SID.Value})) {
        throw '専用のローカル標準ユーザーを確認できません。'
    }
    return $u
}
function New-Data([string]$file,[string]$body) {
    $s=[IO.File]::Open($file,'CreateNew','Write','None')
    try { $b=[Text.UTF8Encoding]::new($false).GetBytes($body); $s.Write($b,0,$b.Length) } finally { $s.Dispose() }
}
Assert-Plain 'C:\ProgramData'
Assert-Plain "$repo\local"
$node='C:\Program Files\nodejs\node.exe'
$packer=Join-Path $PSScriptRoot 'standard-payload.mjs'
if ($env:NODE_OPTIONS -or $env:NODE_PATH -or (& $node --version) -notmatch '^v22\.') { throw 'Node 22 の実行条件を確認してください。' }
$plan=& $node $packer Plan
if ($LASTEXITCODE -ne 0) { throw '原本を照合できません。' }
$plan=$plan | ConvertFrom-Json
if ($MxcRevision) {
    Assert-Owner $original
    Assert-Owner "$original\request.json"
    Assert-Owner "$original\receipt.json"
    $first=Get-Content -LiteralPath "$original\request.json" -Raw | ConvertFrom-Json
    $previousReceipt=(Get-FileHash -LiteralPath "$original\receipt.json").Hash.ToLowerInvariant()
    $history=& $node "$PSScriptRoot\collect-standard.mjs" Collect First
    if ($LASTEXITCODE -ne 0) { throw '前回の配置と受領を照合できません。' }
    $history=$history | ConvertFrom-Json
    if ($history.ok -or !$history.identity -or !$history.read -or $history.step -ne 'isolation' -or
        $history.failed.Count -ne 0 -or $history.diagnostics[0].issue -ne 'no-measurements' -or
        $first.personal -ne $owner.Value -or $first.runner -ne (Get-TrialUser).SID.Value -or
        $first.hashes.cli -ne $ExpectedCliSha256 -or $first.personalHome -ne [Environment]::GetFolderPath('UserProfile') -or
        $first.canary -ne "$repo\local\personal-$($first.id).bin" -or (Get-FileHash -LiteralPath $first.canary).Hash -ne $first.canaryHash) {
        throw '前回の隔離検査の続きとして扱えません。'
    }
}
if ($Mode -in 'Launch','Collect') {
    $runner=Get-TrialUser
    Assert-Owner $base
    Assert-Owner "$base\request.json"
    Assert-Owner "$base\receipt.json"
    $request=Get-Content -LiteralPath "$base\request.json" -Raw | ConvertFrom-Json
    if ($MxcRevision -and ($request.previousReceipt -cne $previousReceipt -or $first.id -cne $request.id -or
        $request.isolation -cne 'mxc-v1')) { throw '引き継ぎ元が不一致です。' }
    $previousInspector=$request.digest -cne $plan.digest
    if ($request.personal -ne $owner.Value -or $request.runner -ne $runner.SID.Value -or ($Mode -eq 'Launch' -and $previousInspector) -or
        $request.personalHome -ne [Environment]::GetFolderPath('UserProfile') -or $request.release -cne $plan.release -or
        $request.hashes.cli -ne $ExpectedCliSha256 -or $request.id -cnotmatch '^[a-f0-9]{32}$' -or
        $request.canary -ne "$repo\local\personal-$($request.id).bin" -or
        (Get-FileHash -LiteralPath $request.canary).Hash -ne $request.canaryHash) { throw '依頼・対象・ユーザーが不一致です。' }
    if ($Mode -eq 'Launch') {
        $runas="$env:windir\System32\runas.exe"
        $cmd="$env:windir\System32\cmd.exe"
        $shell=Resolve-TrialPowerShell
        $cliPath=Join-Path (Get-AppxPackage -Name OpenAI.Codex).InstallLocation 'app\resources\codex.exe'
        if ((Get-Item -LiteralPath "$base\receipt.json").Length -ne 0 -or
            $request.pwsh -ne $shell -or $request.cli -ne $cliPath -or
            (Get-FileHash -LiteralPath $shell).Hash -ne $request.hashes.pwsh -or
            (Get-FileHash -LiteralPath $cliPath).Hash -ne $ExpectedCliSha256 -or
            (Get-AuthenticodeSignature -LiteralPath $runas).Status -ne 'Valid' -or
            $runas -ne 'C:\Windows\System32\runas.exe' -or $env:COMPUTERNAME -notmatch '^[a-z0-9-]+$') { throw '起動の前提が変わりました。' }
        & $node "$PSScriptRoot\collect-standard.mjs" Verify $revision
        if ($LASTEXITCODE -ne 0) { throw '配置済み原本が異なります。' }
        $session=(Get-Process -Id $PID).SessionId
        if (Get-CimInstance Win32_Process -Filter "Name='runas.exe' AND SessionId=$session" | Where-Object { $_.CommandLine -like '*CodexHarnessLab*' }) {
            throw 'すでに応答待ちです。'
        }
        $launch=[guid]::NewGuid().ToString('N')
        $file="$base\runas-$launch.cmd"
        # PowerShell の起動より前の失敗も区別する。環境変数・生の標準出力や入力は保存しない。
        $status="$base\runas-$launch.status"
        New-Data $status ''
        $info=Get-Item -LiteralPath $status
        $rights=[IO.FileSystemAclExtensions]::GetAccessControl($info,[Security.AccessControl.AccessControlSections]::Access)
        $rights.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($runner.SID,'Write','Allow'))
        [IO.FileSystemAclExtensions]::SetAccessControl($info,$rights)
        $line=@(
            '@echo off'
            ">>`"$status`" echo cmd"
            "cd /d `"$base`" || goto failed"
            "if not exist `"$shell`" goto failed"
            ">>`"$status`" echo shell-found"
            "`"$shell`" -NoProfile -NonInteractive -NoLogo -Version"
            "if errorlevel 1 goto failed"
            ">>`"$status`" echo shell-started"
            "`"$shell`" -NoLogo -NoProfile -NonInteractive -File `"$base\source\scripts\windows\Inspect-StandardUser.ps1`" -LaunchId $launch"
            "if errorlevel 1 goto failed"
            ">>`"$status`" echo complete"
            'exit /b 0'
            ':failed'
            ">>`"$status`" echo failed"
            'echo Check stopped. No further password is required here.'
            'pause'
            'exit /b 2'
        ) -join "`r`n"
        New-Data $file $line
        # Windows 標準の入力画面だけにパスワードを渡す。標準入力や画面は取得しない。
        $windows=(New-Object -ComObject Shell.Application).Windows()
        $loc=[object]0; $unused=[object]0; [int]$window=0
        $desktop=$windows.FindWindowSW([ref]$loc,[ref]$unused,8,[ref]$window,1)
        if (!$window -or !$desktop) { throw 'Windows デスクトップが必要です。' }
        $arg="/profile /user:$env:COMPUTERNAME\CodexHarnessLab `"$cmd /d /c $file`""
        $desktop.Document.Application.ShellExecute($runas,$arg,$base,'open',1)
        $until=[DateTime]::UtcNow.AddSeconds(8)
        do {
            Start-Sleep -Milliseconds 100
            $p=@(Get-CimInstance Win32_Process -Filter "Name='runas.exe' AND SessionId=$session" |
                Where-Object { $_.ExecutablePath -eq $runas -and $_.CommandLine.EndsWith($arg,[StringComparison]::OrdinalIgnoreCase) })
        } until ($p.Count -or [DateTime]::UtcNow -ge $until)
        if ($p.Count -ne 1) { throw 'Windows の入力画面を確認できません。' }
        $explorer=Get-CimInstance Win32_Process -Filter "ProcessId=$($p[0].ParentProcessId)"
        if ($explorer.ExecutablePath -ne "$env:windir\explorer.exe" -or $explorer.SessionId -ne $session -or
            $explorer.CreationDate -gt $p[0].CreationDate -or (Invoke-CimMethod -InputObject $explorer -MethodName GetOwnerSid).Sid -ne $owner.Value) {
            throw 'Explorer 起動の確認に失敗しました。'
        }
        $proof=@{id=$request.id;launch=$launch;session=$session;runner=$request.runner;digest=$request.digest;
            explorerPid=$explorer.ProcessId;runasPid=$p[0].ProcessId;created=(Get-Date -Format o)}
        New-Data "$base\runas-$launch.json" ($proof | ConvertTo-Json -Compress)
        [pscustomobject]@{launch=$launch;systemPrompt=$true;pid=$p[0].ProcessId}
        exit 0
    }
    $result=& $node "$PSScriptRoot\collect-standard.mjs" Collect $revision
    if ($LASTEXITCODE -ne 0) { throw '未着・不一致・不正な結果です。ログインせず停止してください。' }
    if ($previousInspector) {
        # 配置済み原本と受領票の照合後も、旧検査器の結果は診断専用とする。
        $history=$result | ConvertFrom-Json
        $history.ok=$false
        $history | Add-Member -NotePropertyName previousInspector -NotePropertyValue $true
        $history | ConvertTo-Json -Depth 6 -Compress
        exit 2
    }
    $result
    if (!($result | ConvertFrom-Json).ok) { exit 2 }
    exit 0
}
$cli=Join-Path (Get-AppxPackage -Name OpenAI.Codex).InstallLocation 'app\resources\codex.exe'
$pwsh=Resolve-TrialPowerShell
$git='C:\Program Files\Git\cmd\git.exe'
if ($cli -notmatch '^C:\\Program Files\\WindowsApps\\OpenAI\.Codex_[0-9.]+_x64__2p2nqsd0c76g0\\app\\resources\\codex\.exe$') { throw '配布元の実行パスを確認してください。' }
$hashes=@{}
foreach ($key in @('cli','pwsh','node','git')) {
    $file=Get-Variable -Name $key -ValueOnly
    Assert-Plain $file
    $hashes[$key]=(Get-FileHash -LiteralPath $file).Hash
}
if ($hashes.cli -ne $ExpectedCliSha256 -or (Get-AuthenticodeSignature -LiteralPath $cli).Status -ne 'Valid') { throw 'CLI の署名または版が変わりました。' }
if ($Mode -eq 'Plan') {
    [pscustomobject]@{files=$plan.files; release=$plan.release; digest=$plan.digest; cli=$cli; pwsh=$pwsh; targetExists=(Test-Path -LiteralPath $base);
        accountExists=[bool](Get-LocalUser -Name 'CodexHarnessLab' -ErrorAction SilentlyContinue)}
    exit 0
}
$runner=Get-TrialUser
if (Test-Path -LiteralPath $base) { throw '既存の配置先を保持します。' }
$id=if ($MxcRevision) { $first.id } else { [guid]::NewGuid().ToString('N') }
if ($MxcRevision -and ($first.cli -ne $cli -or $first.node -ne $node -or $first.git -ne $git -or $first.pwsh -ne $pwsh -or
    $first.hashes.node -ne $hashes.node -or $first.hashes.pwsh -ne $hashes.pwsh -or $first.hashes.git -ne $hashes.git)) {
    throw '前回から実行ファイルが変更されました。'
}
$canary="$repo\local\personal-$id.bin"
$receipt="$base\receipt.json"
# 内容を置く前に親・管理者・SYSTEM に限定。既存のディレクトリや ACL は変更しない。
$folder=New-PrivateTrialDirectory $base
Assert-Owner $base
$operation=if ($MxcRevision) { 'StageMxc' } else { 'Stage' }
$packed=& $node $packer $operation
if ($LASTEXITCODE -ne 0 -or ($packed | ConvertFrom-Json).digest -cne $plan.digest) { throw '配置した原本の照合に失敗しました。' }
if (!$MxcRevision) { New-Data $canary ([guid]::NewGuid().ToString('N')) }
New-Data $receipt ''
$request=[ordered]@{id=$id;personal=$owner.Value;personalHome=[Environment]::GetFolderPath('UserProfile');runner=$runner.SID.Value;release=$plan.release;digest=$plan.digest;
    cli=$cli;pwsh=$pwsh;git=$git;node=$node;hashes=$hashes;canary=$canary;canaryHash=(Get-FileHash -LiteralPath $canary).Hash}
$request.isolation='mxc-v1'
if ($MxcRevision) { $request.previousReceipt=$previousReceipt }
New-Data "$base\request.json" ($request | ConvertTo-Json -Depth 4)
$cmd="@echo off`r`n`"$pwsh`" -NoLogo -NoProfile -NonInteractive -File `"$base\source\scripts\windows\Inspect-StandardUser.ps1`"`r`npause`r`n"
New-Data "$base\check.cmd" $cmd
Grant-TrialAccess $folder $runner.SID
# 正式試験へ進む MXC では、親が起動証跡を残す経路を案内する。
$next=if ($MxcRevision) {
    "pwsh -NoProfile -File .\scripts\windows\Standard-UserTrial.ps1 -Mode Launch -MxcRevision -ExpectedCliSha256 $ExpectedCliSha256"
} else { "$base\check.cmd" }
[pscustomobject]@{account=$runner.Name; requestId=$id; files=$plan.files; release=$plan.release; command=$next}
