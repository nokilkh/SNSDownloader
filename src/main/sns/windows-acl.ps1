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

function To-Json($value) {
    if ($null -eq $value) { return 'null' }
    if ($value -is [bool]) { if ($value) { return 'true' } return 'false' }
    if ($value -is [int] -or $value -is [long]) { return $value.ToString([Globalization.CultureInfo]::InvariantCulture) }
    if ($value -is [string]) {
        $sb = [Text.StringBuilder]::new('"')
        foreach ($ch in $value.ToCharArray()) {
            $code = [int]$ch
            if ($ch -eq '"') { [void]$sb.Append('\"') }
            elseif ($ch -eq '\') { [void]$sb.Append('\\') }
            elseif ($code -lt 0x20) { [void]$sb.AppendFormat('\u{0:x4}', $code) }
            else { [void]$sb.Append($ch) }
        }
        [void]$sb.Append('"')
        return $sb.ToString()
    }
    if ($value -is [Collections.IDictionary]) {
        $parts = [Collections.Generic.List[string]]::new()
        foreach ($k in $value.Keys) {
            [void]$parts.Add((To-Json ([string]$k)) + ':' + (To-Json $value[$k]))
        }
        return '{' + [string]::Join(',', $parts) + '}'
    }
    if ($value -is [Collections.IEnumerable]) {
        $parts = [Collections.Generic.List[string]]::new()
        foreach ($item in $value) {
            [void]$parts.Add((To-Json $item))
        }
        return '[' + [string]::Join(',', $parts) + ']'
    }
    return To-Json ([string]$value)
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
    $hasDacl = $null -ne $raw.DiscretionaryAcl
    return @{
        currentUserSid = $sid.Value
        owner = $acl.GetOwner($identityType).Value
        protected = $acl.AreAccessRulesProtected
        hasDacl = $hasDacl
        aceCount = if ($hasDacl) { $raw.DiscretionaryAcl.Count } else { 0 }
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
    [Console]::WriteLine((To-Json $result))
} catch {
    exit 1
}
