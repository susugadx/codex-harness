function Test-TrialUsersExecute([string]$Sddl) {
    # Get-Acl の Access 表示では SYSAPPID の条件が消える。通常の Users の無条件許可を確認する。
    $acl=[Security.AccessControl.RawSecurityDescriptor]::new($Sddl)
    $rx=[int][Security.AccessControl.FileSystemRights]::ReadAndExecute
    $allowed=$false
    foreach ($ace in $acl.DiscretionaryAcl) {
        if ($ace.AceFlags -band [Security.AccessControl.AceFlags]::InheritOnly) { continue }
        if ($ace.AceType.ToString().StartsWith('AccessDenied') -and ($ace.AccessMask -band $rx)) { return $false }
        if ($ace.AceType -eq [Security.AccessControl.AceType]::AccessAllowed -and
            $ace.SecurityIdentifier.Value -eq 'S-1-5-32-545' -and ($ace.AccessMask -band $rx) -eq $rx) { $allowed=$true }
    }
    return $allowed
}
function Resolve-TrialPowerShell {
    $store=Join-Path (Get-AppxPackage -Name Microsoft.PowerShell).InstallLocation 'pwsh.exe'
    $hash=(Get-FileHash -LiteralPath $store).Hash
    $paths=@($store) + @(Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime.*' | Sort-Object Version -Descending | ForEach-Object {
        Join-Path $_.InstallLocation 'dependencies\native\powershell\pwsh.exe'
    })
    foreach ($path in $paths) {
        if ($path -notmatch '^C:\\Program Files\\WindowsApps\\(?:Microsoft\.PowerShell_[0-9.]+_x64__8wekyb3d8bbwe|OpenAI\.CodexPrimaryRuntime\.v[0-9-]+_[0-9.]+_x64__3k8sg7r9htsxt\\dependencies\\native\\powershell)\\pwsh\.exe$' -or
            !(Test-Path -LiteralPath $path -PathType Leaf) -or
            !(Test-TrialUsersExecute (Get-Acl -LiteralPath $path).Sddl) -or (Get-FileHash -LiteralPath $path).Hash -ne $hash) { continue }
        $sig=Get-AuthenticodeSignature -LiteralPath $path
        if ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -eq 'Microsoft Corporation') { return $path }
    }
    throw '同じ署名済み PowerShell を標準ユーザーで実行できる配置先がありません。'
}

# 新規ディレクトリだけを対象にする。所有者や監査 ACL を書き戻さない。
function New-PrivateTrialDirectory([string]$Path) {
    $who=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $folder=New-Item -ItemType Directory -Path $Path -ErrorAction Stop
    $original=Get-Acl -LiteralPath $folder.FullName
    if (($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $original.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $who.Value) {
        throw '配置先が本人の新規フォルダーではありません。'
    }
    $acl=[Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($sid in @($who.Value,'S-1-5-18','S-1-5-32-544')) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    [IO.FileSystemAclExtensions]::SetAccessControl($folder,$acl)
    if (!(Get-Acl -LiteralPath $Path).AreAccessRulesProtected -or (Get-ChildItem -LiteralPath $Path -Force)) { throw '配置先を保護できません。' }
    return $folder
}
function Grant-TrialAccess([IO.DirectoryInfo]$Folder,[Security.Principal.SecurityIdentifier]$Runner) {
    $slot=Get-Item -LiteralPath (Join-Path $Folder.FullName 'receipt.json') -Force
    $who=[Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($item in @($Folder,$slot)) {
        $item.Refresh()
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            (Get-Acl -LiteralPath $item.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $who.Value) { throw '配置先の実体が変わりました。' }
    }
    $access=[Security.AccessControl.AccessControlSections]::Access
    $acl=[IO.FileSystemAclExtensions]::GetAccessControl($Folder,$access)
    if (!$acl.AreAccessRulesProtected -or $slot.PSIsContainer -or $slot.Length -ne 0 -or $Runner -eq $who) { throw '権限設定の前提が不一致です。' }
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($Runner,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
    [IO.FileSystemAclExtensions]::SetAccessControl($Folder,$acl)
    $fileAcl=[IO.FileSystemAclExtensions]::GetAccessControl($slot,$access)
    $fileAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($Runner,'Write','Allow'))
    [IO.FileSystemAclExtensions]::SetAccessControl($slot,$fileAcl)
}

function Assert-ResumeTools([string]$PriorSource, [string]$CurrentSource) {
    foreach ($name in 'target.mjs','target-cli.mjs') {
        $old = Get-FileHash -LiteralPath (Join-Path $PriorSource "scripts/lib/$name") -ErrorAction Stop
        $new = Get-FileHash -LiteralPath (Join-Path $CurrentSource "scripts/lib/$name") -ErrorAction Stop
        if ($old.Hash -cne $new.Hash) {
            throw '対象識別ツールが変更されています。既存の隔離環境を保持し、再認定するまでモデル試験を再開できません。'
        }
    }
}
