# Windows PowerShell 5.1. Never pass a credential or evaluate a supplied command.
param([ValidateSet('create','inspect','files','cleanup','plain-file')][string]$Mode)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$dir = $env:SNS_ACL_DIR
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$identityType = [Security.Principal.SecurityIdentifier]

function New-PrivateSecurity {
    $sd = [Security.AccessControl.DirectorySecurity]::new()
    $sd.SetOwner($sid)
    $sd.SetAccessRuleProtection($true, $false)
    foreach ($rule in $sd.GetAccessRules($true, $true, $identityType)) {
        $sd.RemoveAccessRuleSpecific($rule)
    }
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $sd.AddAccessRule($rule)
    return $sd
}

function Assert-Plain($path, $directory) {
    $attr = [IO.File]::GetAttributes($path)
    if (($attr -band [IO.FileAttributes]::ReparsePoint) -or
        ([bool]($attr -band [IO.FileAttributes]::Directory) -ne $directory)) { throw 'storage' }
}

if ($Mode -eq 'plain-file') {
    Assert-Plain $dir $false
    $parent = [IO.Directory]::GetParent($dir)
    while ($null -ne $parent) {
        Assert-Plain $parent.FullName $true
        $parent = $parent.Parent
    }
    [Console]::WriteLine('{"plain":true}')
    exit 0
}

function Read-Security($path, $directory) {
    Assert-Plain $path $directory
    if ($directory) { $acl = [IO.Directory]::GetAccessControl($path) }
    else { $acl = [IO.File]::GetAccessControl($path) }
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    $rules = @(
        foreach ($rule in $acl.GetAccessRules($true, $true, $identityType)) {
            @{
                sid = $rule.IdentityReference.Value
                accessControlType = $rule.AccessControlType.ToString()
                isInherited = $rule.IsInherited
                rights = $rule.FileSystemRights.ToString()
                inheritanceFlags = $rule.InheritanceFlags.ToString()
                propagationFlags = $rule.PropagationFlags.ToString()
            }
        }
    )
    return @{
        currentUserSid = $sid.Value
        owner = $acl.GetOwner($identityType).Value
        protected = $acl.AreAccessRulesProtected
        hasDacl = $null -ne $raw.DiscretionaryAcl
        aceCount = $raw.DiscretionaryAcl.Count
        aces = $rules
        isDirectory = $directory
        isReparsePoint = $false
    }
}

function Assert-Fresh($path, $created) {
    Assert-Plain $path $true
    if ([IO.Directory]::GetCreationTimeUtc($path) -ne $created -or
        [IO.Directory]::GetFileSystemEntries($path).Length -ne 0) { throw 'storage' }
}

try {
    if (![IO.Path]::IsPathRooted($dir)) { throw 'storage' }
    $parent = [IO.Path]::GetDirectoryName($dir)
    Assert-Plain $parent $true
    if ($Mode -eq 'create') {
        if ([IO.Directory]::Exists($dir) -or [IO.File]::Exists($dir)) { throw 'storage' }
        # CreateDirectory may silently accept an existing name. Stage under a fresh
        # unpredictable sibling and publish by a no-replace, same-parent move.
        $fresh = [IO.Path]::Combine($parent, [Guid]::NewGuid().ToString('N'))
        if ([IO.Directory]::Exists($fresh) -or [IO.File]::Exists($fresh)) { throw 'storage' }
        $sd = New-PrivateSecurity
        $created = [IO.Directory]::CreateDirectory($fresh, $sd).CreationTimeUtc
        try {
            Assert-Fresh $fresh $created
            $initial = Read-Security $fresh $true
            if ($initial.owner -notin @($sid.Value, 'S-1-5-32-544')) { throw 'storage' }
            if ($initial.owner -ne $sid.Value -or !$initial.protected -or
                !$initial.hasDacl -or $initial.aceCount -ne 1 -or $initial.aces[0].sid -ne $sid.Value) {
                $sd = New-PrivateSecurity
                Assert-Fresh $fresh $created
                [IO.Directory]::SetAccessControl($fresh, $sd)
            }
            Assert-Fresh $fresh $created
            [IO.Directory]::Move($fresh, $dir)
        } finally {
            if ([IO.Directory]::Exists($fresh)) {
                Assert-Fresh $fresh $created
                [IO.Directory]::Delete($fresh, $false)
            }
        }
        Assert-Fresh $dir $created
    }
    $result = Read-Security $dir $true
    if ($Mode -in @('files','cleanup')) {
        $result.files = @{}
        foreach ($name in @('owner.json','session.txt')) {
            $child = [IO.Path]::Combine($dir, $name)
            if ($Mode -eq 'files' -or [IO.File]::Exists($child)) {
                $result.files[$name] = Read-Security $child $false
            }
        }
    }
    [Console]::WriteLine((ConvertTo-Json -InputObject $result -Depth 7 -Compress))
} catch {
    exit 1
}
