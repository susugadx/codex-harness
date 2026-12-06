$syncUtf8 = [Text.UTF8Encoding]::new($false, $true)
$syncFileLimit = 4MB
$syncStateLimit = 128MB
$syncPathComparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }

function Test-SyncWithin([string] $Root, [string] $Path) {
    $prefix = [IO.Path]::TrimEndingDirectorySeparator($Root) + [IO.Path]::DirectorySeparatorChar
    return $Path.Equals($Root, $syncPathComparison) -or $Path.StartsWith($prefix, $syncPathComparison)
}

function Test-SyncComponent([string] $Component) {
    return $Component -notmatch '[<>:"/\\|?*\x00-\x1f]' -and
        $Component -notmatch '[. ]$' -and
        $Component -notmatch '^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)'
}

function Get-SyncPathAttributes([string] $Path) {
    $root = [IO.Path]::GetPathRoot($Path)
    $parts = $Path.Substring($root.Length).Split([IO.Path]::DirectorySeparatorChar, [StringSplitOptions]::RemoveEmptyEntries)
    $current = $root
    for ($index = 0; $index -le $parts.Count; $index++) {
        if ($index -gt 0) {
            $current = [IO.Path]::Combine($current, $parts[$index - 1])
        }
        try {
            $attributes = [IO.File]::GetAttributes($current)
        } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
            return $null
        } catch {
            throw 'path-unreadable'
        }
        if ($attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw 'link-or-reparse-point'
        }
        if ($index -lt $parts.Count -and !$attributes.HasFlag([IO.FileAttributes]::Directory)) {
            throw 'parent-is-not-directory'
        }
    }
    return $attributes
}

function Resolve-SyncProtectedLocation([string] $Path) {
    $root = [IO.Path]::GetPathRoot($Path)
    $parts = $Path.Substring($root.Length).Split([IO.Path]::DirectorySeparatorChar, [StringSplitOptions]::RemoveEmptyEntries)
    $current = $root
    foreach ($part in $parts) {
        $current = [IO.Path]::Combine($current, $part)
        try {
            $attributes = [IO.File]::GetAttributes($current)
            if ($attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
                $link = [IO.DirectoryInfo]::new($current).ResolveLinkTarget($true)
                if ($null -eq $link) { throw 'invalid-personal-link' }
                $current = $link.FullName
            }
        } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
            continue
        } catch {
            throw 'personal-settings-path-unreadable'
        }
    }
    return $current
}

function Get-SyncDestinationRoot([string] $Path, [string] $SourceRoot) {
    if (![IO.Path]::IsPathFullyQualified($Path) -or
        ($IsWindows -and $Path -notmatch '^[A-Za-z]:[\\/]')) {
        throw 'destination-root-must-be-an-absolute-local-path'
    }
    $volume = [IO.Path]::GetPathRoot($Path)
    $parts = $Path.Substring($volume.Length) -split $(if ($IsWindows) { '[\\/]' } else { '/' })
    foreach ($part in $parts) {
        if ($part -and (!(Test-SyncComponent $part) -or ($IsWindows -and $part.Contains('~')))) {
            throw 'unsafe-destination-root-component'
        }
    }
    $path = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Path))
    if ($IsWindows -and [IO.DriveInfo]::new($volume).DriveType -ne [IO.DriveType]::Fixed) {
        throw 'destination-root-must-be-on-a-fixed-drive'
    }
    $tempRoot = if ($IsWindows) {
        [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'Temp')
    } else {
        '/tmp'
    }
    $tempRoot = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($tempRoot))
    if ($path.Equals($tempRoot, $syncPathComparison) -or !(Test-SyncWithin $tempRoot $path)) {
        throw 'destination-root-must-be-below-local-temp'
    }
    if ((Test-SyncWithin $SourceRoot $path) -or (Test-SyncWithin $path $SourceRoot)) {
        throw 'destination-root-overlaps-source'
    }
    $protectedPaths = foreach ($profileRoot in @($HOME, [Environment]::GetFolderPath('UserProfile'), $env:USERPROFILE)) {
        if ($profileRoot -and [IO.Path]::IsPathFullyQualified($profileRoot)) {
            [IO.Path]::Combine($profileRoot, '.codex')
            [IO.Path]::Combine($profileRoot, '.agents')
        }
    }
    if ($env:CODEX_HOME) {
        $protectedPaths = @($protectedPaths) + $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:CODEX_HOME)
    }
    foreach ($protected in $protectedPaths) {
        $protected = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($protected))
        foreach ($location in @($protected, (Resolve-SyncProtectedLocation $protected))) {
            if ((Test-SyncWithin $location $path) -or (Test-SyncWithin $path $location)) {
                throw 'destination-root-overlaps-personal-settings'
            }
        }
    }
    $attributes = Get-SyncPathAttributes $path
    if ($null -eq $attributes -or !$attributes.HasFlag([IO.FileAttributes]::Directory)) {
        throw 'destination-root-must-be-an-existing-directory'
    }
    return $path
}

function Test-SyncAssetPath([string] $Relative) {
    foreach ($part in ($Relative.Split('/'))) {
        if ($part -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$' -or !(Test-SyncComponent $part)) {
            return $false
        }
    }
    return $true
}

function Get-SyncOwnedKind([string] $Relative) {
    if ($Relative -ceq '.codex/AGENTS.md') { return 'Policy' }
    if ($Relative -cmatch '^\.codex/agents/[a-z0-9]+(?:-[a-z0-9]+)*\.toml$') {
        return 'Roles'
    }
    if ($Relative -cmatch '^\.agents/skills/[a-z0-9]+(?:-[a-z0-9]+)*/(.+)$' -and
        (Test-SyncAssetPath $Matches[1]) -and
        [IO.Path]::GetExtension($Relative) -cin @('.md', '.yaml', '.toml', '.backup')) {
        return 'Skills'
    }
    throw 'path-outside-managed-layout'
}

function Get-SyncChildPath([string] $Root, [string] $Relative) {
    $path = [IO.Path]::GetFullPath([IO.Path]::Combine($Root, $Relative))
    if (!(Test-SyncWithin $Root $path) -or $Root.Equals($path, $syncPathComparison)) {
        throw 'path-outside-root'
    }
    return $path
}

function Get-SyncHash([byte[]] $Bytes) {
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($Bytes)).ToLowerInvariant()
}

function Get-SyncFile([string] $Path, [long] $Limit = $syncFileLimit) {
    $attributes = Get-SyncPathAttributes $Path
    if ($null -eq $attributes) {
        return @{ bytes = $null; hash = $null }
    }
    if ($attributes.HasFlag([IO.FileAttributes]::Directory) -or $attributes.HasFlag([IO.FileAttributes]::Device) -or
        ($IsLinux -and (Get-Item -LiteralPath $Path -Force).UnixStat.ItemType -ne 'File')) {
        throw 'path-is-not-a-regular-file'
    }
    try {
        $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
        try {
            if ($stream.Length -gt $Limit) { throw 'file-too-large' }
            $bytes = [byte[]]::new([int] $stream.Length)
            $stream.ReadExactly($bytes, 0, $bytes.Length)
        } finally {
            $stream.Dispose()
        }
    } catch {
        if ($_.Exception.Message -eq 'file-too-large') { throw }
        throw 'file-unreadable'
    }
    return @{ bytes = $bytes; hash = Get-SyncHash $bytes }
}

function ConvertFrom-SyncJson([byte[]] $Bytes) {
    $json = $syncUtf8.GetString($Bytes).TrimStart([char] 0xFEFF)
    return ConvertFrom-Json -InputObject $json -AsHashtable -Depth 30
}

function Get-SyncInventory([string] $SourceRoot, [string] $Scope) {
    $manifestFile = Get-SyncFile (Get-SyncChildPath $SourceRoot 'distribution/manifest.json')
    if ($null -eq $manifestFile.hash) { throw 'manifest-missing' }
    try { $manifest = ConvertFrom-SyncJson $manifestFile.bytes } catch { throw 'manifest-invalid-json' }
    if ($manifest.schemaVersion -cne 1 -or $manifest.version -cnotmatch '^\d+\.\d+\.\d+$' -or
        $manifest.origins -isnot [System.Collections.IDictionary] -or $manifest.artifacts -isnot [array] -or
        $manifest.artifacts.Count -eq 0 -or $manifest.textExtensions -isnot [array] -or
        @($manifest.textExtensions | Where-Object { $_ -cnotin @('.md', '.yaml', '.toml') }).Count -gt 0) {
        throw 'manifest-invalid-schema'
    }
    foreach ($origin in $manifest.origins.Values) {
        $notice = $origin['notice']
        if ($origin.repository -cnotmatch '^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' -or
            ($null -ne $origin.revision -and $origin.revision -cnotmatch '^[0-9a-f]{40}$') -or
            $origin.license -cnotin @('Apache-2.0', 'NOASSERTION') -or
            ($origin.license -ceq 'Apache-2.0' -and ($null -eq $origin.revision -or !$notice))) {
            throw 'manifest-invalid-origin'
        }
        if ($notice) {
            if ($notice -cnotmatch '^licenses/[A-Za-z0-9-]+\.txt$' -or
                $null -eq (Get-SyncFile (Get-SyncChildPath $SourceRoot $notice)).hash) {
                throw 'manifest-invalid-notice'
            }
        }
    }
    $entries = @{}
    $artifactIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($artifact in $manifest.artifacts) {
        $id = $artifact.id
        if ($id -cnotmatch '^[a-z0-9]+(?:-[a-z0-9]+)*$' -or
            !$manifest.origins.Contains($artifact.origin) -or
            !$artifactIds.Add("$($artifact.kind)/$id") -or $artifact.files -isnot [array]) {
            throw 'manifest-invalid-artifact'
        }
        switch -CaseSensitive ($artifact.kind) {
            policy {
                if ($id -cne 'windows' -or $artifact.files.Count -ne 1 -or $artifact.files[0] -cne 'AGENTS.md') {
                    throw 'manifest-invalid-policy'
                }
                $sourcePrefix = 'policy/windows'
                $destinationPrefix = '.codex'
            }
            role {
                if ($artifact.files.Count -ne 1 -or $artifact.files[0] -cne "$id.toml") {
                    throw 'manifest-invalid-role'
                }
                $sourcePrefix = 'agents'
                $destinationPrefix = '.codex/agents'
            }
            skill {
                if ('SKILL.md' -cnotin $artifact.files) { throw 'manifest-missing-skill-entry' }
                $sourcePrefix = "skills/$id"
                $destinationPrefix = ".agents/skills/$id"
            }
            default { throw 'manifest-unknown-artifact-kind' }
        }
        if ($artifact.sourceRoot -cne $sourcePrefix) { throw 'manifest-invalid-source-root' }
        foreach ($file in $artifact.files) {
            if ($file -isnot [string] -or !(Test-SyncAssetPath $file)) { throw 'manifest-invalid-file' }
            $destination = "$destinationPrefix/$file"
            $kind = Get-SyncOwnedKind $destination
            if ($entries.ContainsKey($destination)) { throw 'manifest-duplicate-destination' }
            $entries.Add($destination, @{
                path = $destination
                source = "$sourcePrefix/$file"
                kind = $kind
                normalize = [IO.Path]::GetExtension($file) -cin $manifest.textExtensions
            })
        }
    }
    $paths = [string[]] @($entries.Keys)
    [Array]::Sort($paths, [StringComparer]::Ordinal)
    $selected = @(
        foreach ($path in $paths) {
            $entry = $entries[$path]
            if ($Scope -in @('All', $entry.kind)) { $entry }
        }
    )
    if ($selected.Count -eq 0) { throw 'manifest-scope-has-no-files' }
    return @{ version = $manifest.version; hash = $manifestFile.hash; entries = $selected }
}

function Test-SyncEolEquivalent([byte[]] $First, [byte[]] $Second) {
    try {
        $left = $syncUtf8.GetString($First).Replace("`r`n", "`n")
        $right = $syncUtf8.GetString($Second).Replace("`r`n", "`n")
        return $left.Equals($right, [StringComparison]::Ordinal)
    } catch [Text.DecoderFallbackException] {
        return $false
    }
}
