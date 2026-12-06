#requires -Version 7.4
<#
.SYNOPSIS
明示したローカル一時ディレクトリへハーネス原本を試験配布する。
.DESCRIPTION
Plan は既定で読み取り専用。Apply は競合がない場合だけ書き込む。
Verify は対象のハッシュと発見候補を返す。
Restore は直近の適用から選択範囲を復元し、手編集したファイルを保持する。
中断時は表示された対象を確認後、Recover に Scope と同じ planDigest を渡して中断前へ戻す。復旧後は Plan からやり直す。
適用と復元は隔離先の backups/harness-sync に元バイトと中断回復情報を保存する。
.PARAMETER DestinationRoot
Windows のローカル AppData/Temp または Linux の /tmp の直下または配下にある、
既存の専用ディレクトリ。個人設定ディレクトリとの重複は拒否する。
.PARAMETER Scope
隔離先の .codex/AGENTS.md、.agents/skills、.codex/agents を、All または個別に指定する。
.PARAMETER ExpectedPlanDigest
Apply で指定した場合、先に取得した Plan の planDigest と一致する場合だけ書き込む。省略時はその場で計画して適用する。
Recover では PendingRecovery の planDigest が必須。Scope は復旧対象の全ファイルを含める。
.OUTPUTS
JSON と終了値。0 は成功、2 は競合または検証不一致、1 は入力・処理エラー。
#>
[CmdletBinding()]
param(
    [ValidateSet('Plan', 'Apply', 'Verify', 'Restore', 'Recover')]
    [string] $Mode = 'Plan',
    [string] $DestinationRoot,
    [ValidateSet('All', 'Policy', 'Skills', 'Roles')]
    [string] $Scope = 'All',
    [ValidatePattern('^[0-9a-f]{64}$')]
    [string] $ExpectedPlanDigest
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'HarnessDistribution.Paths.ps1')
. (Join-Path $PSScriptRoot 'HarnessDistribution.Transaction.ps1')

$scopeSpecified = $PSBoundParameters.ContainsKey('Scope')
function Invoke-HarnessSync {
    $result = $null
    if (!$DestinationRoot) { throw 'destination-root-required' }
    if ($ExpectedPlanDigest -and $Mode -notin @('Apply', 'Recover')) { throw 'plan-digest-requires-apply-or-recover' }
    $source = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    $root = Get-SyncDestinationRoot $DestinationRoot $source
    $prefix = if ($IsWindows) { 'Global\codex-harness-sync-' } else { 'codex-harness-sync-' }
    $mutex = [Threading.Mutex]::new($false, ($prefix + (Get-SyncDestinationId $root)))
    $locked = $false
    $report = [ordered]@{ mode = $Mode; scope = $Scope; status = 'Ok'; writes = 0; recovery = 'NotNeeded'; recoveryWrites = 0 }
    $exitCode = 0
    try {
        try {
            $locked = $mutex.WaitOne(0)
        } catch [Threading.AbandonedMutexException] {
            $locked = $true
        }
        if (!$locked) {
            $report.status = 'Busy'
            return @{ report = $report; code = 2 }
        }
        $state = Get-SyncState $root
        if ($null -ne $state.pending) {
            $report.pendingMode = $state.pending.mode
            $report.files = @($state.pending.changes | ForEach-Object {
                @{ path = $_.path; kind = Get-SyncOwnedKind $_.path; status = 'Pending'
                   beforeHash = $_.beforeHash; afterHash = $_.afterHash }
            })
            $report.planDigest = $state.recoveryDigest
            if ($Mode -ne 'Recover' -or !$scopeSpecified -or !$ExpectedPlanDigest) {
                $report.status = 'PendingRecovery'
                return @{ report = $report; code = 2 }
            }
            if ($ExpectedPlanDigest -cne $report.planDigest -or
                ($Scope -ne 'All' -and @($report.files | Where-Object kind -ne $Scope).Count -gt 0)) {
                $report.status = 'PlanChanged'
                return @{ report = $report; code = 2 }
            }
            $null = $state.Remove('recoveryDigest')
            $undone = Undo-SyncPending $root $state -Explicit
            $report.recoveryWrites = $undone.writes
            if ($undone.conflicts.Count -gt 0) {
                $report.status = 'Conflict'
                $report.recovery = 'Blocked'
                $report.files = $undone.conflicts
                return @{ report = $report; code = 2 }
            }
            $report.recovery = 'Recovered'
            return @{ report = $report; code = 0 }
        }
        if ($Mode -eq 'Recover') {
            $report.status = 'NothingToRecover'
            return @{ report = $report; code = 0 }
        }

        if ($Mode -eq 'Restore') {
            if ($state.history.Count -eq 0) {
                $report.status = 'NothingToRestore'
                $report.files = @()
                return @{ report = $report; code = 0 }
            }
            $latest = $state.history[-1]
            $restore = Get-SyncRestorePlan $root $Scope $latest
            $report.version = $latest.version
            $report.sourceDigest = $latest.sourceDigest
            $report.files = $restore.files
            if ($restore.conflicts -gt 0) {
                $report.status = 'Conflict'
                $exitCode = 2
            }
            if ($restore.changes.Count -gt 0) {
                $nextHistory = @($state.history | Select-Object -SkipLast 1)
                if ($restore.remaining.Count -gt 0) {
                    $nextHistory += @{ version = $latest.version; sourceDigest = $latest.sourceDigest; changes = $restore.remaining }
                }
                $result = Invoke-SyncTransaction $root $state 'Restore' $restore.changes $nextHistory
            }
        } else {
            $inventory = Get-SyncInventory $source $Scope
            $plan = Get-SyncPlan $root $source $inventory $state
            $report.version = $plan.version
            $report.sourceDigest = $plan.sourceDigest
            $report.planDigest = $plan.planDigest
            $report.files = $plan.files
            if ($plan.conflicts -gt 0) {
                $report.status = 'Conflict'
                return @{ report = $report; code = 2 }
            }
            if ($Mode -eq 'Verify') {
                $verified = @($plan.files | Where-Object status -in @('Adopt', 'Current'))
                $report.skillEntrypoints = @($verified | Where-Object path -cmatch '^\.agents/skills/[^/]+/SKILL\.md$' | ForEach-Object path)
                $report.roleFiles = @($verified | Where-Object kind -eq 'Roles' | ForEach-Object path)
                if ($verified.Count -ne $plan.files.Count) {
                    $report.status = 'OutOfDate'
                    $exitCode = 2
                }
            }
            if ($Mode -eq 'Apply') {
                if ($ExpectedPlanDigest -and $ExpectedPlanDigest -cne $plan.planDigest) {
                    $report.status = 'PlanChanged'
                    return @{ report = $report; code = 2 }
                }
                $changes = @(New-SyncApplyChanges $root $source $inventory $plan)
                if ($changes.Count -gt 0) {
                    $nextHistory = @($state.history) + @(@{
                        version = $plan.version; sourceDigest = $plan.sourceDigest; changes = $changes
                    })
                    $result = Invoke-SyncTransaction $root $state 'Apply' $changes $nextHistory
                }
            }
        }
        if ($null -ne $result) {
            $report.writes = $result.writes
            if ($result.recovery -ne 'NotNeeded') {
                $report.status = 'TransactionFailed'
                $report.recovery = $result.recovery
                $report.recoveryWrites += [int] $result['recoveryWrites']
                $report.failure = $result.failure
                $report.recoveryConflicts = @($result['conflicts'] | Where-Object { $null -ne $_ })
                $exitCode = 1
            }
        }
        return @{ report = $report; code = $exitCode }
    } finally {
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

try {
    $outcome = Invoke-HarnessSync
} catch {
    $reason = $_.Exception.Message
    if ($reason -cnotmatch '^[a-z-]+$') { $reason = 'operation-failed' }
    $outcome = @{
        report = @{ mode = $Mode; scope = $Scope; status = 'Error'; reason = $reason }
        code = 1
    }
}
ConvertTo-Json -InputObject $outcome.report -Depth 10 -Compress
exit $outcome.code
