param([Parameter(Mandatory)][ValidateSet('Measure','Inspect','Remove','DiscardPending')][string]$Operation)
$ErrorActionPreference = 'Stop'
#requires -Version 7.4
$record = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
if ($Operation -eq 'Measure') {
    if ($record.drive -cnotmatch '^[A-Z]$') { throw 'drive' }
    $drive = [IO.DriveInfo]::new($record.drive + ':\')
    if ($drive.DriveType -ne [IO.DriveType]::Fixed) { throw 'drive' }
    if ($record.memory -ne $true) {
        [Console]::WriteLine($drive.AvailableFreeSpace)
        exit 0
    }
    $memory = $null
    try {
        Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', 'CimCmdlets', 'CimCmdlets.psd1'))
        $allocated = 0L
        $used = 0L
        $files = CimCmdlets\Get-CimInstance -ClassName Win32_PageFileUsage -Property AllocatedBaseSize,CurrentUsage
        foreach ($file in $files) {
            if ($null -eq $file.AllocatedBaseSize -or $null -eq $file.CurrentUsage -or
                $file.CurrentUsage -gt $file.AllocatedBaseSize) { throw 'pagefile' }
            $allocated += [long]$file.AllocatedBaseSize * 1MB
            $used += [long]$file.CurrentUsage * 1MB
        }
        $counter = @(CimCmdlets\Get-CimInstance -ClassName Win32_PerfRawData_PerfOS_Memory -Property AvailableBytes,CommittedBytes,CommitLimit)
        if ($counter.Count -ne 1) { throw 'memory' }
        $memory = @{
            availableBytes = $counter[0].AvailableBytes
            committedBytes = $counter[0].CommittedBytes
            commitLimitBytes = $counter[0].CommitLimit
            pageFileBytes = $allocated
            pageFileUsedBytes = $used
        }
    } catch { $memory = $null }
    [Console]::WriteLine((@{ freeBytes = $drive.AvailableFreeSpace; memory = $memory } | ConvertTo-Json -Compress))
    exit 0
}

# 指定パスを受け取らず、親がロック中の専用領域から一件だけ再取得する。
$root = [Environment]::CurrentDirectory
if ([IO.Path]::GetFileName($root) -cne 'codex-harness-space-v1' -or
    ![IO.File]::Exists([IO.Path]::Combine($root, 'space.lock'))) { throw 'scope' }
$bytes = [IO.File]::ReadAllBytes([IO.Path]::Combine($root, 'space.json'))
if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)) -ne $record.store) { throw 'changed' }
if ($Operation -eq 'DiscardPending') {
    $name = 'space.pending'
    $scratch = $record
    if ($scratch.size -lt 0 -or $scratch.size -gt 8MB -or $scratch.hash -cnotmatch '^[0-9a-f]{64}$') { throw 'pending' }
} else {
    if ($record.generation -cnotmatch '^[0-9a-f]{64}$' -or $record.plan -cnotmatch '^[0-9a-f]{64}$') { throw 'scope' }
    $store = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json -AsHashtable
    $matchesFound = @($store.data.reservations | Where-Object { $_.generation -ceq $record.generation })
    $scratch = $matchesFound[0].scratch
    $name = $record.generation + '.sample'
    if ($matchesFound.Count -ne 1 -or $matchesFound[0].active -ne $false -or
        $scratch.name -cne $name -or $scratch.purpose -cne 'synthetic-input' -or $scratch.regenerable -ne $true -or
        ($Operation -eq 'Inspect' -and $scratch.phase -cne 'ready') -or
        ($Operation -eq 'Remove' -and ($scratch.phase -cne 'deleting' -or $scratch.approval -cne $record.plan))) {
        throw 'sample'
    }
}
# パスで開き直すと検査済みファイルと削除対象が異なり得る。
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

public static class SpaceScratch {
    [StructLayout(LayoutKind.Sequential)]
    struct Info {
        public uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
    [DllImport("kernel32.dll")]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, [Out] byte[] data, int size);
    [DllImport("kernel32.dll")]
    static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref int value, int size);

    public static void Verify(string path, uint volume, ulong index, long born, int size, string hash, bool remove) {
        // OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, no sharing
        using (var file = CreateFile(path, 0x80000000u | (remove ? 0x10000u : 0u), 0,
                                     IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
            Info info;
            var streams = new byte[1024];
            if (file.IsInvalid || !GetFileInformationByHandle(file, out info) ||
                (info.Attributes & 0x410) != 0 || info.Links != 1 || info.Volume != volume ||
                ((ulong)info.IndexHigh << 32 | info.IndexLow) != index ||
                (((long)info.CreatedHigh << 32 | info.CreatedLow) - 116444736000000000L) * 100 != born ||
                info.SizeHigh != 0 || info.SizeLow != size ||
                !GetFileInformationByHandleEx(file, 7, streams, streams.Length) ||
                BitConverter.ToUInt32(streams, 0) != 0 || BitConverter.ToUInt32(streams, 4) != 14 ||
                System.Text.Encoding.Unicode.GetString(streams, 24, 14) != "::$DATA")
                throw new IOException();
            using (var reader = new FileStream(file, FileAccess.Read))
            using (var sha = SHA256.Create()) {
                var actual = BitConverter.ToString(sha.ComputeHash(reader)).Replace("-", "").ToLowerInvariant();
                if (actual != hash) throw new IOException();
                int disposition = 1;
                if (remove && !SetFileInformationByHandle(file, 4, ref disposition, 4)) throw new IOException();
            }
        }
    }
}
'@
$id = $scratch.identity
[SpaceScratch]::Verify([IO.Path]::Combine($root, $name), $id.volume, $id.index, $id.born,
    $scratch.size, $scratch.hash, ($Operation -ne 'Inspect'))
[Console]::WriteLine('true')
