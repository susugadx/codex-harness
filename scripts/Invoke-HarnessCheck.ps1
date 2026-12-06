[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('SandboxRead','Prepare','Preflight','Probe','Matrix','Eval','QA','Review','Check','Assessment')][string]$Mode,
    [string]$LabRoot,
    [string]$PersonalSid,
    [string]$RunId = 'initial',
    [string]$Job,
    [string[]]$Scope,
    [string]$AttemptId = 'initial',
    [ValidateSet('E1','E2','E3')][string]$CaseId = 'E1'
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw '実モデルの初回認定は Windows ネイティブで行ってください。' }
if (($Mode -ne 'SandboxRead' -or $LabRoot) -and -not ($LabRoot -and [IO.Path]::IsPathFullyQualified($LabRoot))) { throw '隔離環境内の絶対パスが必要です。' }
$cli = (Get-Command codex.exe -CommandType Application | Select-Object -First 1).Source
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ($Mode -eq 'SandboxRead' -and -not $LabRoot) {
    & $node (Join-Path $PSScriptRoot 'lib/harness-cli.mjs') SandboxRead $cli
    exit $LASTEXITCODE
}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$argsForDriver = @((Join-Path $PSScriptRoot 'lib/harness-cli.mjs'), $Mode, $LabRoot, $sid, $cli, $RunId, $AttemptId)
if ($Mode -eq 'Prepare') { $argsForDriver += $PersonalSid }
if ($Mode -in 'QA','Review') { $argsForDriver += @($Job) + $Scope }
if ($Mode -eq 'Check') { $argsForDriver += @($Job,$CaseId) + $Scope }
& $node @argsForDriver
exit $LASTEXITCODE
