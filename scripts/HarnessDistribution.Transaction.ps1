function Get-SyncDestinationId([string] $Root) {
    if ($IsWindows) { $Root = $Root.ToUpperInvariant() }
    return Get-SyncHash ($syncUtf8.GetBytes($Root))
}

function Get-SyncState([string] $Root) {
    $file = Get-SyncFile (Get-SyncChildPath $Root 'backups/harness-sync/state.json') $syncStateLimit
    $destinationId = Get-SyncDestinationId $Root
    if ($null -eq $file.hash) {
        return @{ schemaVersion = 1; destinationId = $destinationId; history = @(); pending = $null }
    }
    try {
        $state = ConvertFrom-SyncJson $file.bytes
        if ($state.schemaVersion -cne 1 -or $state.destinationId -cne $destinationId -or
            $state.history -isnot [array] -or !$state.Contains('pending')) {
            throw 'invalid-state'
        }
        foreach ($transaction in $state.history) {
            if ($transaction.version -cnotmatch '^\d+\.\d+\.\d+$' -or
                $transaction.sourceDigest -cnotmatch '^[0-9a-f]{64}$') {
                throw 'invalid-history'
            }
            Assert-SyncChanges $transaction.changes
            foreach ($change in $transaction.changes) {
                if ($null -eq $change.afterHash) { throw 'invalid-history-change' }
            }
        }
        if ($null -ne $state.pending) {
            if ($state.pending.mode -cnotin @('Apply', 'Restore')) { throw 'invalid-pending' }
            Assert-SyncChanges $state.pending.changes
        }
    } catch {
        throw 'state-invalid-or-for-different-destination'
    }
    return $state
}

function Assert-SyncChanges($Changes) {
    if ($Changes -isnot [array] -or $Changes.Count -eq 0) { throw 'invalid-changes' }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($change in $Changes) {
        $null = Get-SyncOwnedKind $change.path
        if (!$seen.Add($change.path) -or
            ($null -eq $change.beforeHash -and $null -eq $change.afterHash)) {
            throw 'invalid-change'
        }
        foreach ($phase in 'before', 'after') {
            $hash = $change[$phase + 'Hash']
            $data = $change[$phase + 'Bytes']
            if ($null -eq $hash) {
                if ($null -ne $data) { throw 'invalid-absent-snapshot' }
            } elseif ($hash -cnotmatch '^[0-9a-f]{64}$' -or $data -isnot [string] -or
                $data.Length -gt [Math]::Ceiling($syncFileLimit / 3) * 4 -or
                (Get-SyncHash ([Convert]::FromBase64String($data))) -cne $hash) {
                throw 'invalid-snapshot'
            }
        }
    }
}

function New-SyncChange([string] $Path, $Before, $After) {
    return @{
        path = $Path
        beforeHash = $Before.hash
        beforeBytes = if ($null -ne $Before.hash) { [Convert]::ToBase64String($Before.bytes) }
        afterHash = $After.hash
        afterBytes = if ($null -ne $After.hash) { [Convert]::ToBase64String($After.bytes) }
    }
}

function Get-SyncPlan([string] $Root, [string] $SourceRoot, $Inventory, $State) {
    $previous = @{}
    foreach ($transaction in $State.history) {
        foreach ($change in $transaction.changes) {
            $previous[$change.path] = $change.afterHash
        }
    }
    $files = @(
        foreach ($entry in $Inventory.entries) {
            $file = [ordered]@{
                path = $entry.path; kind = $entry.kind; status = 'Conflict'; reason = $null
                sourceSha256 = $null; destinationSha256 = $null; previousSha256 = $previous[$entry.path]
                equivalentLineEndings = $false
            }
            try {
                $source = Get-SyncFile (Get-SyncChildPath $SourceRoot $entry.source)
                if ($null -eq $source.hash) { throw 'source-missing' }
                $file.sourceSha256 = $source.hash
                $destination = Get-SyncFile (Get-SyncChildPath $Root $entry.path)
                $file.destinationSha256 = $destination.hash
                $tracked = $null -ne $file.previousSha256
                $sameBytes = $source.hash -ceq $destination.hash
                if (!$sameBytes -and $entry.normalize -and $null -ne $destination.hash) {
                    $file.equivalentLineEndings = Test-SyncEolEquivalent $source.bytes $destination.bytes
                }
                $sameContent = $sameBytes -or $file.equivalentLineEndings
                if ($tracked -and $destination.hash -cne $file.previousSha256) {
                    $file.reason = 'destination-changed-since-apply'
                } elseif ($sameContent) {
                    $file.status = if ($tracked) { 'Current' } else { 'Adopt' }
                } elseif ($null -eq $destination.hash) {
                    $file.status = 'Create'
                } elseif ($tracked) {
                    $file.status = 'Update'
                } else {
                    $file.reason = 'unmanaged-content-at-destination'
                }
            } catch {
                $file.reason = $_.Exception.Message
            }
            $file
        }
    )
    $sourceLines = @($Inventory.hash) + @($files | ForEach-Object { "$($_.path) $($_.sourceSha256)" })
    $sourceDigest = Get-SyncHash ($syncUtf8.GetBytes($sourceLines -join "`n"))
    $destinationLines = @((Get-SyncDestinationId $Root), $sourceDigest) + @(
        $files | ForEach-Object { "$($_.path) $($_.destinationSha256) $($_.previousSha256) $($_.status) $($_.reason)" }
    )
    return @{
        version = $Inventory.version
        sourceDigest = $sourceDigest
        planDigest = Get-SyncHash ($syncUtf8.GetBytes($destinationLines -join "`n"))
        files = $files
        conflicts = @($files | Where-Object status -eq 'Conflict').Count
    }
}

function New-SyncApplyChanges([string] $Root, [string] $SourceRoot, $Inventory, $Plan) {
    foreach ($index in 0..($Plan.files.Count - 1)) {
        $file = $Plan.files[$index]
        $entry = $Inventory.entries[$index]
        $source = Get-SyncFile (Get-SyncChildPath $SourceRoot $entry.source)
        $destination = Get-SyncFile (Get-SyncChildPath $Root $entry.path)
        if ($source.hash -cne $file.sourceSha256 -or $destination.hash -cne $file.destinationSha256) {
            throw 'plan-inputs-changed'
        }
        switch ($file.status) {
            Adopt { New-SyncChange $file.path $destination $destination }
            Create { New-SyncChange $file.path $destination $source }
            Update { New-SyncChange $file.path $destination $source }
        }
    }
    $manifest = Get-SyncFile (Get-SyncChildPath $SourceRoot 'distribution/manifest.json')
    if ($manifest.hash -cne $Inventory.hash) { throw 'manifest-changed-since-plan' }
}

function Remove-SyncStagingFile([string] $Stage) {
    $attributes = Get-SyncPathAttributes $Stage
    if ($null -ne $attributes) {
        if ($attributes.HasFlag([IO.FileAttributes]::Directory) -or $attributes.HasFlag([IO.FileAttributes]::Device)) {
            throw 'invalid-staging-file'
        }
        [IO.File]::Delete($Stage)
    }
}

function Set-SyncAtomicFile {
    param([string] $Path, [byte[]] $Bytes, [string] $Stage, [bool] $Replace, [switch] $CheckHash, $ExpectedHash)
    $null = Get-SyncPathAttributes $Path
    $null = Get-SyncPathAttributes $Stage
    $directory = [IO.Path]::GetDirectoryName($Path)
    $null = [IO.Directory]::CreateDirectory($directory)
    $stream = [IO.File]::Open($Stage, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $stream.Write($Bytes)
        $stream.Flush($true)
    } finally {
        $stream.Dispose()
    }
    if ($CheckHash) {
        if ((Get-SyncFile $Path).hash -cne $ExpectedHash) { throw 'destination-changed-during-operation' }
    } else {
        $null = Get-SyncPathAttributes $Path
    }
    [IO.File]::Move($Stage, $Path, $Replace)
}

function Save-SyncState([string] $Root, $State) {
    $path = Get-SyncChildPath $Root 'backups/harness-sync/state.json'
    $stage = Get-SyncChildPath $Root 'backups/harness-sync/stage.tmp'
    $bytes = $syncUtf8.GetBytes((ConvertTo-Json -InputObject $State -Depth 20 -Compress))
    if ($bytes.Length -gt $syncStateLimit) { throw 'state-too-large' }
    $null = Get-SyncPathAttributes $path
    $directory = [IO.Path]::GetDirectoryName($path)
    if ($IsWindows) {
        $null = [IO.Directory]::CreateDirectory($directory)
    } else {
        $mode = [IO.UnixFileMode]::UserRead -bor [IO.UnixFileMode]::UserWrite -bor [IO.UnixFileMode]::UserExecute
        $null = [IO.Directory]::CreateDirectory($directory, $mode)
        if (([IO.File]::GetUnixFileMode($directory) -band ([IO.UnixFileMode] 63)) -ne 0) {
            throw 'backup-directory-must-be-private'
        }
    }
    Remove-SyncStagingFile $stage
    Set-SyncAtomicFile $path $bytes $stage $true
}

function Set-SyncManagedFile([string] $Root, $Change, [switch] $Undo) {
    $oldHash, $newHash, $newBytes = if ($Undo) {
        $Change.afterHash, $Change.beforeHash, $Change.beforeBytes
    } else {
        $Change.beforeHash, $Change.afterHash, $Change.afterBytes
    }
    $null = Get-SyncOwnedKind $Change.path
    $path = Get-SyncChildPath $Root $Change.path
    $file = Get-SyncFile $path
    if ($file.hash -cne $oldHash) { throw 'destination-changed-during-operation' }
    if ($oldHash -ceq $newHash) { return }
    if ($null -eq $newHash) {
        $null = Get-SyncPathAttributes $path
        [IO.File]::Delete($path)
    } else {
        $stage = Get-SyncChildPath $Root 'backups/harness-sync/stage.tmp'
        Set-SyncAtomicFile $path ([Convert]::FromBase64String($newBytes)) $stage ($null -ne $oldHash) -CheckHash -ExpectedHash $oldHash
    }
}

function Undo-SyncPending([string] $Root, $State) {
    $changes = $State.pending.changes
    $completed = [Collections.Generic.List[object]]::new()
    $conflicts = @(
        foreach ($change in $changes) {
            try {
                $file = Get-SyncFile (Get-SyncChildPath $Root $change.path)
                if ($file.hash -ceq $change.beforeHash) { continue }
                if ($file.hash -cne $change.afterHash) { throw 'destination-changed-during-interruption' }
                $completed.Add($change)
            } catch {
                @{ path = $change.path; status = 'Conflict'; reason = $_.Exception.Message }
            }
        }
    )
    Remove-SyncStagingFile (Get-SyncChildPath $Root 'backups/harness-sync/stage.tmp')
    for ($index = $completed.Count - 1; $index -ge 0; $index--) {
        Set-SyncManagedFile $Root $completed[$index] -Undo
    }
    if ($conflicts.Count -eq 0) {
        $State.pending = $null
        Save-SyncState $Root $State
    }
    return @{ writes = $completed.Count; conflicts = $conflicts }
}

function Invoke-SyncTransaction([string] $Root, $State, [string] $Mode, [array] $Changes, [array] $NextHistory) {
    $changesToWrite = @($Changes | Where-Object { $_.beforeHash -cne $_.afterHash })
    if ($changesToWrite.Count -eq 0) {
        foreach ($change in $Changes) {
            Set-SyncManagedFile $Root $change
        }
        $State.history = $NextHistory
        Save-SyncState $Root $State
        return @{ writes = 0; recovery = 'NotNeeded' }
    }
    $originalHistory = $State.history
    $pending = @{ mode = $Mode; changes = $changesToWrite }
    $State.pending = $pending
    Save-SyncState $Root $State
    $failedPath = 'backups/harness-sync/state.json'
    try {
        foreach ($change in $Changes) {
            $failedPath = $change.path
            Set-SyncManagedFile $Root $change
        }
        $State.history = $NextHistory
        $State.pending = $null
        $failedPath = 'backups/harness-sync/state.json'
        Save-SyncState $Root $State
        return @{ writes = $changesToWrite.Count; recovery = 'NotNeeded' }
    } catch {
        $reason = $_.Exception.Message
        if ($reason -cnotmatch '^[a-z-]+$') { $reason = 'file-write-failed' }
        $failure = @{ path = $failedPath; reason = $reason }
        $State.history = $originalHistory
        $State.pending = $pending
        try {
            $undone = Undo-SyncPending $Root $State
            if ($undone.conflicts.Count -gt 0) {
                return @{
                    writes = 0; recovery = 'Blocked'; recoveryWrites = $undone.writes
                    conflicts = $undone.conflicts; failure = $failure
                }
            }
        } catch {
            return @{ writes = 0; recovery = 'Blocked'; conflicts = @(); failure = $failure }
        }
        return @{ writes = 0; recovery = 'RolledBack'; recoveryWrites = $undone.writes; failure = $failure }
    }
}

function Get-SyncRestorePlan([string] $Root, [string] $Scope, $Latest) {
    $changes = [Collections.Generic.List[object]]::new()
    $remaining = [Collections.Generic.List[object]]::new()
    $files = @(
        foreach ($change in $Latest.changes) {
            $kind = Get-SyncOwnedKind $change.path
            if ($Scope -notin @('All', $kind)) {
                $remaining.Add($change)
                continue
            }
            $result = @{ path = $change.path; kind = $kind; status = 'Conflict'; reason = $null }
            try {
                $current = Get-SyncFile (Get-SyncChildPath $Root $change.path)
                if ($current.hash -cne $change.afterHash) { throw 'destination-changed-since-apply' }
                $changes.Add(@{
                    path = $change.path
                    beforeHash = $change.afterHash
                    beforeBytes = $change.afterBytes
                    afterHash = $change.beforeHash
                    afterBytes = $change.beforeBytes
                })
                $result.status = if ($null -eq $change.beforeHash) { 'Remove' } elseif (
                    $change.beforeHash -ceq $change.afterHash
                ) { 'Leave' } else { 'Revert' }
            } catch {
                $result.reason = $_.Exception.Message
                $remaining.Add($change)
            }
            $result
        }
    )
    return @{
        files = $files
        changes = $changes.ToArray()
        remaining = $remaining.ToArray()
        conflicts = @($files | Where-Object status -eq 'Conflict').Count
    }
}
