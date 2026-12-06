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
            # 旧形式は変更内容を直接持つ。新しい復元記録は直近の履歴を参照する。
            if ($state.pending.Contains('paths')) {
                if ($state.pending.mode -cne 'Restore' -or $state.pending.Contains('changes') -or
                    $state.pending.paths -isnot [array] -or $state.history.Count -eq 0) { throw 'invalid-restore' }
                $lookup = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
                foreach ($item in $state.history[-1].changes) { $lookup.Add($item.path, $item) }
                $state.pending.changes = @(
                    foreach ($path in $state.pending.paths) {
                        if ($path -isnot [string] -or !$lookup.ContainsKey($path)) { throw 'invalid-restore-path' }
                        Reverse-SyncChange $lookup[$path]
                    }
                )
            }
            Assert-SyncChanges $state.pending.changes
            $state.recoveryDigest = $file.hash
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

function Set-SyncAtomicFile {
    param([string] $Root, [string] $Path, [byte[]] $Bytes, [bool] $Replace, [switch] $CheckHash, $ExpectedHash)
    # 強制終了で残ったファイルは所有者を判定できない。再開時も新しい名前を排他的に確保する。
    $stage = Get-SyncChildPath $Root ('backups/harness-sync/stage-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $null = Get-SyncPathAttributes $Path
    $null = Get-SyncPathAttributes $stage
    $directory = [IO.Path]::GetDirectoryName($Path)
    $null = [IO.Directory]::CreateDirectory($directory)
    $stream = [IO.File]::Open($stage, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        try {
            $stream.Write($Bytes, 0, $Bytes.Length)
            $stream.Flush($true)
        } finally {
            $stream.Dispose()
        }
        if ($CheckHash) {
            if ((Get-SyncFile $Path).hash -cne $ExpectedHash) { throw 'destination-changed-during-operation' }
        } else {
            $null = Get-SyncPathAttributes $Path
        }
        [IO.File]::Move($stage, $Path, $Replace)
    } catch {
        $null = Get-SyncPathAttributes $stage
        [IO.File]::Delete($stage)
        throw
    }
}

function Reverse-SyncChange($Change) {
    return @{
        path = $Change.path
        beforeHash = $Change.afterHash
        beforeBytes = $Change.afterBytes
        afterHash = $Change.beforeHash
        afterBytes = $Change.beforeBytes
    }
}

function ConvertTo-SyncStateBytes($State) {
    $bytes = $syncUtf8.GetBytes((ConvertTo-Json -InputObject $State -Depth 20 -Compress))
    if ($bytes.Length -gt $syncStateLimit) { throw 'state-too-large' }
    return ,$bytes
}

function Save-SyncState([string] $Root, $State) {
    $path = Get-SyncChildPath $Root 'backups/harness-sync/state.json'
    $bytes = ConvertTo-SyncStateBytes $State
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
    Set-SyncAtomicFile $Root $path $bytes $true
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
        Set-SyncAtomicFile $Root $path ([Convert]::FromBase64String($newBytes)) ($null -ne $oldHash) -CheckHash -ExpectedHash $oldHash
    }
}

function Undo-SyncPending([string] $Root, $State, [switch] $Explicit) {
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
    # 明示復旧は全件の事前照合後に書く。処理中の障害は回収できる分を巻き戻す。
    if ($Explicit -and $conflicts.Count) { return @{ writes = 0; conflicts = $conflicts } }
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
    # 復元時は履歴を維持したまま対象の名前だけを重ねる。全件分の容量を適用前に確認する。
    if ($Mode -eq 'Apply') {
        $check = @{} + $State
        $check.history = $NextHistory
        $check.pending = @{ mode = 'Restore'; paths = @($Changes | ForEach-Object path) }
        $null = ConvertTo-SyncStateBytes $check
    }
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
    $State.pending = if ($Mode -eq 'Restore') {
        @{ mode = 'Restore'; paths = @($changesToWrite | ForEach-Object path) }
    } else { $pending }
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
                $changes.Add((Reverse-SyncChange $change))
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
