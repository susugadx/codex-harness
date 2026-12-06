#Requires -Version 7.4
# 専用デスクトップでこの案件の検証だけを待ち受ける。登録・常駐・秘密入力は行わない。
$ErrorActionPreference='Stop'
$base='C:\ProgramData\CodexHarnessLab\mxc'
if (!$IsWindows -or $PSScriptRoot -cne 'C:\ProgramData\CHL') { throw '専用の入口から起動してください。' }
$me=[Security.Principal.WindowsIdentity]::GetCurrent()
$q=Get-Content "$base\request.json" -Raw|ConvertFrom-Json
$cur=Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
$cmd=Get-CimInstance Win32_Process -Filter "ProcessId=$($cur.ParentProcessId)"
$desktop=Get-CimInstance Win32_Process -Filter "ProcessId=$($cmd.ParentProcessId)"
if ($me.User.Value -ne $q.runner -or $me.User.Value -eq $q.personal -or $me.Name -ne "$env:COMPUTERNAME\CodexHarnessLab" -or
    $me.Groups.Value -contains 'S-1-5-32-544' -or $me.Groups.Value -notcontains 'S-1-5-32-545' -or
    $cur.ExecutablePath -ne $q.pwsh -or $cmd.ExecutablePath -ne "$env:windir\System32\cmd.exe" -or
    $desktop.ExecutablePath -ne "$env:windir\explorer.exe" -or $cur.SessionId -ne $cmd.SessionId -or
    $cur.SessionId -ne $desktop.SessionId -or $desktop.CreationDate -gt $cmd.CreationDate -or $cmd.CreationDate -gt $cur.CreationDate -or
    (Invoke-CimMethod -InputObject $desktop -MethodName GetOwnerSid).Sid -ne $me.User.Value) {throw '専用デスクトップを確認できません。'}
foreach ($name in 'OPENAI_API_KEY','CODEX_API_KEY','OPENAI_BASE_URL','CODEX_HOME','CODEX_WINDOWS_REGISTERED_CORE','CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY','NODE_OPTIONS','NODE_PATH','CODEX_ACCESS_TOKEN') {
    if ([Environment]::GetEnvironmentVariable($name)) { throw '環境変数を確認してください。' }
}
$env:Path=@((Split-Path $q.cli),(Split-Path $q.pwsh),'C:\Program Files\nodejs','C:\Program Files\Git\cmd',"$env:windir\System32","$env:windir\System32\WindowsPowerShell\v1.0") -join ';'
$lab=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CodexHarnessLabs\ac-01'
if ($lab -ne "$env:USERPROFILE\AppData\Local\CodexHarnessLabs\ac-01" -or $lab -ne "$env:LOCALAPPDATA\CodexHarnessLabs\ac-01") { throw '保存先が異なります。' }
function Check-Owner($p) {
    if ((Get-Item -LiteralPath $p -Force).Attributes -band [IO.FileAttributes]::ReparsePoint -or
        (Get-Acl -LiteralPath $p).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $q.personal) {throw '所有者不一致'}
}
Check-Owner $PSScriptRoot
Check-Owner $PSCommandPath
Write-Host '専用画面で開始しました。この窓は開いたまま、Win＋L で普段のユーザーに戻ってください。'
function Test-ResumeStop([string]$Root,[datetime]$Deadline) {
    return (Get-Date) -ge $Deadline -or (Test-Path -LiteralPath (Join-Path $Root 'finish.flag'))
}
$until=(Get-Date).AddMinutes(30)
$previous='initial'
for ($n=1; (Get-Date) -lt $until; $n++) {
    $folder="$PSScriptRoot\r$n"
    while (!(Test-Path -LiteralPath "$folder\ready")) {
        if (Test-ResumeStop $PSScriptRoot $until) {return}
        Start-Sleep -Seconds 3
    }
    foreach ($p in $folder,"$folder\ready","$folder\grant.json","$folder\source","$folder\receipt.json") { Check-Owner $p }
    if ((Get-Item "$folder\receipt.json").Length -ne 0) {continue}
    $grant=Get-Content "$folder\grant.json" -Raw|ConvertFrom-Json
    if ($grant.id -cne $q.id -or $grant.run -cne "ac01r$n" -or $grant.prior -cne $q.release -or
        $grant.nonce -cnotmatch '^[a-f0-9]{32}$' -or $grant.runnerHash -cne (Get-FileHash $PSCommandPath).Hash -or
        $grant.request -cne (Get-FileHash "$base\request.json").Hash -or $grant.receipt -cne (Get-FileHash "$base\receipt.json").Hash -or
        $grant.release -ceq $previous -or (Test-Path "$lab\control\cleanup-blocked.json") -or (Test-Path "$lab\client\auth.json") -or
        (Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=4')) {throw '再開条件を確認できません。'}
    try { $s=[IO.File]::OpenRead($q.canary);$s.Dispose();throw '個人の領域を読み取れます。' } catch [UnauthorizedAccessException] {}
    foreach ($k in 'cli','pwsh','node','git') {
        if ((Get-FileHash $q.$k).Hash -cne $q.hashes.$k -or (Get-Command ([IO.Path]::GetFileName($q.$k)) -CommandType Application|Select-Object -First 1).Source -ne $q.$k) { throw '実行ファイルが変わりました。' }
    }
    Set-Location -LiteralPath "$folder\source"
    $previous=$grant.release
    if (Test-ResumeStop $PSScriptRoot $until) {return}
    & $q.node .\scripts\lib\resume-trial.mjs $me.User.Value $q.cli $lab 2>$null
    if ($LASTEXITCODE -eq 0) { Write-Host '試験終了';return }
    if ($LASTEXITCODE -ne 2 -or (Test-Path "$lab\control\cleanup-blocked.json")) { throw '安全のため終了しました。' }
    Write-Host '結果送信済み。修正の有無を待っています。'
    $until=(Get-Date).AddMinutes(30)
}
