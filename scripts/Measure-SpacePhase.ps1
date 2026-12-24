#requires -Version 7.4
param(
    [Parameter(Mandatory)][System.Diagnostics.Process] $Child,
    [Parameter(Mandatory)][string] $Generation
)
$ErrorActionPreference = 'Stop'
if ($Generation -cnotmatch '\A[a-f0-9]{64}\z' -or $Child.MachineName -ne '.' -or $Child.Id -eq $PID) {
    throw 'invalid phase'
}

$summary = [pscustomobject]@{
    generation = $Generation
    samples = 0L
    missing = 0L
    maxGapMs = 0L
    minAvailableBytes = $null
    peakCommittedBytes = $null
    minCommitHeadroomBytes = $null
}

# 起動から最初の観測までと、最後の観測から終了までの空白も含む。時刻と PID は出力しない。
$timer = [Diagnostics.Stopwatch]::StartNew()
if ($Child.HasExited) { return $summary }
$elapsed = ([datetime]::UtcNow - $Child.StartTime.ToUniversalTime()).TotalMilliseconds
if ($elapsed -lt 0) { throw 'invalid phase time' }
$last = -[long][math]::Ceiling($elapsed)
try {
    Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', 'CimCmdlets', 'CimCmdlets.psd1'))
} catch {
    $summary.missing++
    return $summary
}

while (-not $Child.HasExited) {
    try {
        $rows = @(CimCmdlets\Get-CimInstance -ClassName Win32_PerfRawData_PerfOS_Memory -Property AvailableBytes,CommittedBytes,CommitLimit -OperationTimeoutSec 2)
        if ($rows.Count -ne 1) { throw 'memory' }
        $memory = $rows[0]
        if ($null -eq $memory.AvailableBytes -or $null -eq $memory.CommittedBytes -or
            $null -eq $memory.CommitLimit -or $memory.CommitLimit -eq 0 -or
            $memory.CommittedBytes -gt $memory.CommitLimit) { throw 'memory' }
        $available = [long]$memory.AvailableBytes
        $committed = [long]$memory.CommittedBytes
        $headroom = [long]$memory.CommitLimit - $committed
        if ($Child.HasExited) { break }

        $now = $timer.ElapsedMilliseconds
        $summary.maxGapMs = [math]::Max($summary.maxGapMs, $now - $last)
        $last = $now
        if ($summary.samples -eq 0 -or $available -lt $summary.minAvailableBytes) {
            $summary.minAvailableBytes = $available
        }
        if ($summary.samples -eq 0 -or $committed -gt $summary.peakCommittedBytes) {
            $summary.peakCommittedBytes = $committed
        }
        if ($summary.samples -eq 0 -or $headroom -lt $summary.minCommitHeadroomBytes) {
            $summary.minCommitHeadroomBytes = $headroom
        }
        $summary.samples++
    } catch { $summary.missing++ }
    if ($Child.WaitForExit(1000)) { break }
}
$summary.maxGapMs = [math]::Max($summary.maxGapMs, $timer.ElapsedMilliseconds - $last)
$summary
