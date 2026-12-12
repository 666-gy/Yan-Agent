$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('yan-path-repair-test-' + [Guid]::NewGuid().ToString('N'))
$registryRoot = 'Software\YanAgentRepairTests\' + [Guid]::NewGuid().ToString('N')
New-Item -ItemType Directory -Path $fixtureRoot | Out-Null
# Match the shipped layout, while keeping every writable artifact isolated.
[IO.File]::WriteAllText((Join-Path $fixtureRoot 'Repair.ps1'), [IO.File]::ReadAllText((Join-Path $repo 'build\path-repair\Repair.ps1'),[Text.Encoding]::UTF8), (New-Object Text.UTF8Encoding($true)))
Copy-Item -LiteralPath (Join-Path $repo 'lib\update-install.ps1') -Destination (Join-Path $fixtureRoot 'update-install.ps1')
. (Join-Path $fixtureRoot 'Repair.ps1')
$script:ProductKey = $registryRoot + '\Product'
$script:UninstallKey = $registryRoot + '\Uninstall'
$script:ProtocolKey = $registryRoot + '\Protocol'
$script:StatusBox = $null
$script:LogFile = $null
$script:Failures = @()
$script:Passed = 0
$script:FakePath = 'C:\Unrelated;%CUSTOM_TOOLS%'
$script:FailShortcut = $false
$script:RecycleCalls = @()
$script:ShortcutCalls = @()
$script:OriginalReadInstall = ${function:ReadInstall}
$script:FakeMachine = ''
$script:ElevationMode = ''
$script:ElevationCalls = 0
$script:RealAppData = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'yan-agent'
$script:HiddenDirectories = @($script:RealAppData, [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))
$script:RealLinks = @((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Yan Agent.lnk'), (Join-Path ([Environment]::GetFolderPath('Programs')) 'Yan Agent.lnk'))

function Assert-Test([bool]$Condition, [string]$Message) { if (-not $Condition) { throw $Message } }
function Expect-Throw([scriptblock]$Action, [string]$Pattern = '.') {
  $thrown = $false
  try { & $Action } catch { $thrown = $true; if ($_.Exception.Message -notmatch $Pattern) { throw "Unexpected error: $($_.Exception.Message)" } }
  Assert-Test $thrown 'Expected an exception but the operation succeeded.'
}
function Run-Test([string]$Name, [scriptblock]$Action) {
  try { & $Action; $script:Passed++; Write-Host "PASS $Name" }
  catch { $script:Failures += "$Name`: $($_.Exception.Message) [$($_.ScriptStackTrace)]"; Write-Host "FAIL $Name`: $($_.Exception.Message)" }
}
function Test-Path {
  [CmdletBinding()]
  param([Parameter(Position=0)][string]$Path, [string]$LiteralPath, [string]$PathType)
  $p = if ($LiteralPath) { $LiteralPath } else { $Path }
  if ($p -eq (Join-Path $script:RealAppData 'YanData') -or $p -in $script:RealLinks) { return $false }
  $args = @{LiteralPath=$p}
  if ($PathType) { $args.PathType=$PathType }
  Microsoft.PowerShell.Management\Test-Path @args
}
function Get-ChildItem {
  [CmdletBinding()]
  param([Parameter(Position=0)][string]$Path,[string]$LiteralPath,[switch]$Force,[switch]$File,[switch]$Recurse,[string]$Filter)
  $p = if ($LiteralPath) { $LiteralPath } else { $Path }
  if ($p -in $script:HiddenDirectories) { return }
  $args = @{LiteralPath=$p;Force=$Force;File=$File;Recurse=$Recurse}
  if ($Filter) { $args.Filter=$Filter }
  Microsoft.PowerShell.Management\Get-ChildItem @args
}
function Get-Process { [CmdletBinding()] param([string]$Name) }
function ReadInstall([Microsoft.Win32.RegistryHive]$Hive) {
  if ($Hive -eq [Microsoft.Win32.RegistryHive]::LocalMachine) { return $script:FakeMachine }
  & $script:OriginalReadInstall $Hive
}
function Start-Process {
  [CmdletBinding()]
  param([string]$FilePath,[string]$ArgumentList,[string]$Verb,[string]$WindowStyle,[switch]$PassThru,[switch]$Wait)
  Assert-Test ($script:ElevationMode -in @('cancel','failed')) 'Unexpected process execution was blocked by the test.'
  Assert-Test ($Verb -eq 'RunAs' -and $ArgumentList -match '-MachineCleanup') 'Unexpected elevation request.'
  $script:ElevationCalls++
  if ($script:ElevationMode -eq 'cancel') { throw 'injected-uac-cancel' }
  return @{ExitCode=1}
}
function PathValue([string]$Hive) {
  Assert-Test ($Hive -eq 'HKCU') 'Test must never touch machine PATH.'
  return @{Hive='HKCU';Key='Environment';Exists=$true;Value=$script:FakePath;Kind=2}
}
function SetPathValue($Snapshot,[string]$Value,[switch]$Restore) {
  Assert-Test ($Snapshot.Hive -eq 'HKCU' -and $Snapshot.Key -eq 'Environment') 'Unexpected PATH target.'
  $script:FakePath=$Value
}
function MakeShortcut([string]$File,[string]$Target) {
  $script:ShortcutCalls += @{File=$File;Target=$Target}
  if ($script:FailShortcut) { throw 'injected-shortcut-failure' }
  # Deliberately do not create any real .lnk files.
}
function Recycle([string]$Directory) {
  Assert-Test ($Directory.StartsWith($fixtureRoot+'\',[StringComparison]::OrdinalIgnoreCase)) 'Unexpected recycle target.'
  $script:RecycleCalls += $Directory
  # Deliberately do not use the real recycle bin.
}
function New-App([string]$Directory,[string]$Version='2.0.0-beta.1-rc.1') {
  New-Item -ItemType Directory -Path (Join-Path $Directory 'resources\app.asar.unpacked\lib') -Force | Out-Null
  foreach ($name in @('Yan Agent.exe','Uninstall Yan Agent.exe','resources\app.asar')) {
    [IO.File]::WriteAllText((Join-Path $Directory $name),'fixture '+$name)
  }
  @{name='yan-agent';version=$Version;buildId='fixture'} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Directory 'resources\app.asar.unpacked\lib\build-manifest.json') -Encoding UTF8
  [IO.File]::WriteAllText((Join-Path $Directory 'resources\app.asar.unpacked\lib\update-install.ps1'),'old helper fixture')
}
function Set-TestRegistration([string]$Directory) {
  $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser','Registry64')
  try {
    foreach ($name in @($script:ProductKey,$script:UninstallKey,$script:ProtocolKey)) { $base.DeleteSubKeyTree($name,$false) }
    $key=$base.CreateSubKey($script:ProductKey);$key.SetValue('InstallLocation',$Directory);$key.SetValue('AddToPath',1,[Microsoft.Win32.RegistryValueKind]::DWord);$key.Dispose()
    $key=$base.CreateSubKey($script:UninstallKey);$key.SetValue('UninstallString','original-uninstall');$key.SetValue('DisplayVersion','2.0.0-beta.1-rc.1');$key.Dispose()
    $key=$base.CreateSubKey($script:ProtocolKey);$key.SetValue('','original-protocol');$key.Dispose()
  } finally {$base.Dispose()}
}

try {
  Run-Test 'CopyVerified copies and hashes nested files without overwriting' {
    $from=Join-Path $fixtureRoot 'copy-source';$to=Join-Path $fixtureRoot 'copy-target'
    New-App $from
    CopyVerified $from $to
    foreach($file in Get-ChildItem -LiteralPath $from -File -Recurse) {
      $relative=$file.FullName.Substring($from.Length+1)
      Assert-Test ((Get-FileHash -LiteralPath $file.FullName).Hash -eq (Get-FileHash -LiteralPath (Join-Path $to $relative)).Hash) "Copy mismatch: $relative"
    }
    Expect-Throw { CopyVerified $from $to } 'exists|存在'
    AssertApp $to -Source
  }
  Run-Test 'CopyVerified rejects mismatched destination hash' {
    $from=Join-Path $fixtureRoot 'hash-source';$to=Join-Path $fixtureRoot 'hash-target'
    New-Item -ItemType Directory -Path $from | Out-Null
    [IO.File]::WriteAllText((Join-Path $from 'file.txt'),'payload')
    function Get-FileHash { param([string]$LiteralPath,[string]$Algorithm) if($LiteralPath.StartsWith($to+'\')) {return @{Hash='mismatch'}}; Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm }
    try { Expect-Throw { CopyVerified $from $to } '校验失败' } finally { Remove-Item Function:\Get-FileHash }
    Assert-Test ([IO.File]::ReadAllText((Join-Path $from 'file.txt')) -eq 'payload') 'Source was modified.'
  }
  Run-Test 'Paths reject relative UNC and quoted values; app source rejects old machine release' {
    foreach($bad in @('relative','\\server\share\app','D:\bad"path')) { Expect-Throw { FullPath $bad } }
    Assert-Test (Overlaps 'D:\App' 'd:\app\child') 'Child path was not identified.'
    Assert-Test (-not (Overlaps 'D:\App' 'D:\Application')) 'Sibling path was incorrectly identified.'
    $old=Join-Path $fixtureRoot 'old-version';New-App $old '1.8.0'
    Expect-Throw { AssertApp $old -Source } '1.8.0'
  }
  Run-Test 'Junctions are rejected before copying their contents' {
    $real=Join-Path $fixtureRoot 'junction-real';$junction=Join-Path $fixtureRoot 'junction-link'
    New-Item -ItemType Directory -Path $real | Out-Null
    New-Item -ItemType Junction -Path $junction -Target $real | Out-Null
    try { Expect-Throw { AssertPlainPath $junction } '联接'; Expect-Throw { CopyVerified $junction (Join-Path $fixtureRoot 'junction-copy') } '联接' }
    finally { [IO.Directory]::Delete($junction) }
  }
  Run-Test 'ReplacePath matches exact entries and preserves variables and unrelated prefixes' {
    $value='C:\Tools;"D:\Yan Agent\";%CUSTOM_TOOLS%;D:\Yan Agent-extra'
    $result=ReplacePath $value @('d:\yan agent') 'E:\Yan Agent' $true
    Assert-Test ($result -eq 'C:\Tools;%CUSTOM_TOOLS%;D:\Yan Agent-extra;E:\Yan Agent') "Unexpected PATH: $result"
    Assert-Test ((ReplacePath 'E:\Yan Agent;C:\Tools' @('D:\Yan Agent') 'e:\yan agent' $true) -eq 'E:\Yan Agent;C:\Tools') 'New entry duplicated.'
    Assert-Test ((ReplacePath 'D:\Yan Agent;C:\Tools' @('D:\Yan Agent') 'E:\Yan Agent' $false) -eq 'C:\Tools') 'Disabled PATH opt-in was ignored.'
  }
  Run-Test 'ExportRegistry records absent isolated keys without throwing' {
    $absent=$registryRoot+'\Absent'
    $result=ExportRegistry HKCU $absent (Join-Path $fixtureRoot 'absent.reg')
    Assert-Test ($result -eq $false) 'Missing registry key should produce Exists=false.'
  }
  Run-Test 'Drive-root destination parent is accepted on Windows PowerShell 5.1' {
    foreach($disk in [IO.DriveInfo]::GetDrives() | Where-Object {$_.IsReady -and $_.DriveType -eq 'Fixed'}) {
      $chosen=Join-Path $disk.RootDirectory.FullName 'yan agent'
      $parent=Split-Path -Parent (FullPath $chosen)
      EnsureDirectory $parent
      Assert-Test ([IO.Directory]::Exists($parent)) 'Drive root was rejected.'
    }
    $nested=Join-Path $fixtureRoot 'new parent with spaces'
    EnsureDirectory $nested;EnsureDirectory $nested
    Assert-Test ([IO.Directory]::Exists($nested)) 'Missing parent was not created.'
  }
  Run-Test 'FullPath accepts spaces forward slashes quoted paths and lowercase drives' {
    Assert-Test ((FullPath 'x:/yan agent') -ieq 'X:\yan agent') 'Forward slash path rejected.'
    Assert-Test ((FullPath ' "x:/yan agent/" ') -ieq 'X:\yan agent') 'Quoted path rejected.'
    foreach($invalid in @('X:relative','relative/path','\\server\share','X:\bad"path')){Expect-Throw {FullPath $invalid}}
  }
  Run-Test 'Stale machine C path does not override chosen historical directory' {
    $case=Join-Path $fixtureRoot 'stale-machine';$source=Join-Path $case 'wrong source';$target=Join-Path $case 'history chosen'
    New-App $source;Set-TestRegistration $source
    $script:FakeMachine=$source;$script:ElevationMode='cancel'
    try {Expect-Throw {RepairInstall ($target.Replace('\','/')) $true} 'injected-uac-cancel'
      Assert-Test ((ReadInstall CurrentUser) -eq $source) 'Source was changed after cancellation.'
    }finally{$script:FakeMachine='';$script:ElevationMode='';$script:ElevationCalls=0}
  }
  Run-Test 'RepairInstall rejects overlapping and reserved destinations before mutation' {
    $source=Join-Path $fixtureRoot 'reject-source';New-App $source;Set-TestRegistration $source
    foreach($target in @($source,(Join-Path $source 'child'),$fixtureRoot,[IO.Path]::GetPathRoot($fixtureRoot),$script:RealAppData)) { Expect-Throw { RepairInstall $target $false } }
    Assert-Test ((ReadInstall CurrentUser) -eq $source) 'Registration changed during rejection.'
  }
  Run-Test 'RepairInstall rollback restores existing target, registry and PATH on shortcut failure' {
    $case=Join-Path $fixtureRoot 'rollback';$source=Join-Path $case 'source';$target=Join-Path $case 'target'
    New-App $source;New-App $target
    [IO.File]::WriteAllText((Join-Path $target 'target-marker.txt'),'must survive')
    Set-TestRegistration $source;$beforePath=$script:FakePath;$script:FailShortcut=$true
    try { Expect-Throw { RepairInstall $target $false } 'injected-shortcut-failure' } finally {$script:FailShortcut=$false}
    Assert-Test ((ReadInstall CurrentUser) -eq $source) 'Install registration was not restored.'
    Assert-Test ($script:FakePath -eq $beforePath) 'PATH was not restored.'
    Assert-Test ([IO.File]::ReadAllText((Join-Path $target 'target-marker.txt')) -eq 'must survive') 'Previous target was not restored.'
    Assert-Test (Test-Path -LiteralPath (Join-Path $source 'Yan Agent.exe')) 'Original app was removed.'
    Assert-Test ($script:RecycleCalls.Count -eq 0) 'Failed repair attempted source cleanup.'
    $journal=Get-ChildItem -LiteralPath $case -Recurse -Filter transaction.xml | Select-Object -First 1
    Assert-Test ((Import-Clixml -LiteralPath $journal.FullName).State -eq 'RolledBack') 'Rollback state not recorded.'
  }
  Run-Test 'Successful repair commits only isolated registration and verified target' {
    $case=Join-Path $fixtureRoot 'success';$source=Join-Path $case 'source';$target=Join-Path $case 'chosen app with spaces'
    New-App $source;Set-TestRegistration $source
    $script:OwnerSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    try {$result=RepairInstall $target $false}finally{$script:OwnerSid=''}
    $rules=(Get-Acl -LiteralPath $target).GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Assert-Test (@($rules | Where-Object {$_.IdentityReference.Value -eq $sid -and ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::Modify) -eq [Security.AccessControl.FileSystemRights]::Modify}).Count -gt 0) 'Repaired application lacks current-user Modify permission.'
    Assert-Test ((ReadInstall CurrentUser) -eq $target) 'Target registration not committed.'
    Assert-Test ((Import-Clixml -LiteralPath $result.Journal).State -eq 'Complete') 'Completion not recorded.'
    Assert-Test ($script:RecycleCalls -contains $source) 'Cleanup was not requested after success.'
    Assert-Test (Test-Path -LiteralPath (Join-Path $source 'Yan Agent.exe')) 'Recycle mock should preserve fixture.'
    Assert-Test ([IO.File]::ReadAllText((Join-Path $target 'resources\app.asar.unpacked\lib\update-install.ps1')) -eq [IO.File]::ReadAllText((Join-Path $fixtureRoot 'update-install.ps1'))) 'Helper was not replaced.'
    Expect-Throw { RecoverTransaction $result.Journal } '完成'
  }
  Run-Test 'Recovery handles crash after directory switch but before Switched journal write' {
    $case=Join-Path $fixtureRoot 'crash-window';$source=Join-Path $case 'source';$target=Join-Path $case 'target';$backup=Join-Path $case 'backup'
    New-App $source;New-App $target
    New-Item -ItemType Directory -Path (Join-Path $backup 'previous-target') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $backup 'previous-target\original.txt'),'previous target')
    $id=[Guid]::NewGuid().ToString('N');[IO.File]::WriteAllText((Join-Path $target '.yan-path-repair-id'),$id)
    $j=@{Id=$id;Owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;Source=$source;Target=$target;Backup=$backup;Registry=@();Path=(PathValue HKCU);Links=@();State='Switching';Switched=$false;Machine=''}
    $journal=Join-Path $backup 'transaction.xml';$j | Export-Clixml -LiteralPath $journal
    RecoverTransaction $journal
    Assert-Test ([IO.File]::ReadAllText((Join-Path $target 'original.txt')) -eq 'previous target') 'Original target was not restored after crash window.'
    Assert-Test ((Import-Clixml -LiteralPath $journal).State -eq 'RolledBack') 'Recovery state not persisted.'
  }
  Run-Test 'UAC cancellation and failed machine cleanup roll back user transaction without touching HKLM' {
    foreach($mode in @('cancel','failed')) {
      $case=Join-Path $fixtureRoot ('machine-'+$mode);$source=Join-Path $case 'source';$target=Join-Path $case 'target'
      New-App $source;New-App $target
      [IO.File]::WriteAllText((Join-Path $target 'old-machine-marker.txt'),'machine fixture')
      Set-TestRegistration $source
      $script:FakeMachine=$target;$script:ElevationMode=$mode;$beforePath=$script:FakePath;$recycleBefore=$script:RecycleCalls.Count
      try {
        $pattern=if($mode -eq 'cancel'){'injected-uac-cancel'}else{'管理员清理未完成'}
        Expect-Throw { RepairInstall $target $true } $pattern
        Assert-Test ((ReadInstall CurrentUser) -eq $source) 'User registration was not restored after elevation failure.'
        Assert-Test ((ReadInstall LocalMachine) -eq $target) 'Machine state unexpectedly changed.'
        Assert-Test ($script:FakePath -eq $beforePath) 'User PATH was not restored after elevation failure.'
        Assert-Test ([IO.File]::ReadAllText((Join-Path $target 'old-machine-marker.txt')) -eq 'machine fixture') 'Prior machine target was not restored.'
        Assert-Test ($script:RecycleCalls.Count -eq $recycleBefore) 'Source cleanup attempted after elevation failure.'
      } finally {$script:FakeMachine='';$script:ElevationMode=''}
    }
    Assert-Test ($script:ElevationCalls -eq 2) 'Expected both elevation paths to run through the mock.'
  }
  Run-Test 'Recovery rejects foreign owner and registry keys before any mutation' {
    $case=Join-Path $fixtureRoot 'invalid-journal';$source=Join-Path $case 'source';$target=Join-Path $case 'target';$backup=Join-Path $case 'backup'
    New-App $source;New-App $target;New-Item -ItemType Directory -Path $backup | Out-Null
    $j=@{Id='fixture';Owner='not-current-owner';Source=$source;Target=$target;Backup=$backup;Registry=@();Path=(PathValue HKCU);Links=@();State='Prepared';Switched=$false;Machine=''}
    $journal=Join-Path $backup 'transaction.xml';$j | Export-Clixml -LiteralPath $journal
    Expect-Throw { RecoverTransaction $journal } '账号'
    $j.Owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $j.Registry=@(@{Hive='HKCU';Key='Software\NeverTouchThis';File=(Join-Path $backup 'bad.reg');Exists=$false})
    $j | Export-Clixml -LiteralPath $journal
    Expect-Throw { RecoverTransaction $journal } '注册项'
    Assert-Test (Test-Path -LiteralPath (Join-Path $target 'Yan Agent.exe')) 'Invalid journal affected target.'
  }
  Run-Test 'AssertRegistryFile rejects unrelated registry sections and deletion directives' {
    $file=Join-Path $fixtureRoot 'registry-validation.reg'
    $snapshot=@{Hive='HKCU';Key=$script:ProductKey;File=$file;Exists=$true}
    $header="Windows Registry Editor Version 5.00`r`n`r`n"
    $allowed='[HKEY_CURRENT_USER\'+$script:ProductKey+']'
    [IO.File]::WriteAllText($file,($header+$allowed+"`r`n"+'"Fixture"="safe"'+"`r`n"),[Text.Encoding]::Unicode)
    AssertRegistryFile $snapshot
    foreach($section in @('[HKEY_CURRENT_USER\Software\UnrelatedProduct]','[HKEY_LOCAL_MACHINE\Software\UnrelatedProduct]',('[-HKEY_CURRENT_USER\'+$script:ProductKey+']'))) {
      [IO.File]::WriteAllText($file,($header+$allowed+"`r`n"+$section+"`r`n"),[Text.Encoding]::Unicode)
      Expect-Throw { AssertRegistryFile $snapshot } '范围以外'
    }
  }
  Run-Test 'AssertLinkSnapshot rejects user and public shortcut destinations outside allowed folders' {
    $backup=Join-Path $fixtureRoot 'link-validation';New-Item -ItemType Directory -Path $backup | Out-Null
    $link=@{Path=(Join-Path $fixtureRoot 'outside.lnk');Backup=(Join-Path $backup 'saved.lnk');Exists=$true}
    foreach($machine in @($false,$true)) { Expect-Throw { AssertLinkSnapshot $link $backup $machine } '位置不在允许范围' }
    # This validates a non-existent hypothetical link only; no real link is made.
    $link.Path=Join-Path ([Environment]::GetFolderPath('Desktop')) 'Yan-repair-fixture-never-created.lnk'
    AssertLinkSnapshot $link $backup $false
    $link.Backup=Join-Path $fixtureRoot 'escaped-backup.lnk'
    Expect-Throw { AssertLinkSnapshot $link $backup $false } '备份不合法'
  }
  Run-Test 'Explicit existing-target consent backs up partial remnants and restores them after failure' {
    foreach($outcome in @('failed','success')) {
      $case=Join-Path $fixtureRoot ('partial-'+$outcome);$source=Join-Path $case 'source';$target=Join-Path $case 'partial-target'
      New-App $source;New-Item -ItemType Directory -Path $target -Force | Out-Null
      [IO.File]::WriteAllText((Join-Path $target 'user-remnant.txt'),'must preserve entire old directory')
      Set-TestRegistration $source
      Expect-Throw { RepairInstall $target $false } '不是完整'
      Assert-Test ([IO.File]::ReadAllText((Join-Path $target 'user-remnant.txt')) -eq 'must preserve entire old directory') 'Default rejection changed partial target.'
      if($outcome -eq 'failed') {
        $script:FailShortcut=$true
        try { Expect-Throw { RepairInstall $target $false $true } 'injected-shortcut-failure' } finally {$script:FailShortcut=$false}
        Assert-Test ((ReadInstall CurrentUser) -eq $source) 'Failure did not restore source registration.'
        Assert-Test (-not (Test-Path -LiteralPath (Join-Path $target 'Yan Agent.exe'))) 'Failure retained candidate app in old partial target.'
        Assert-Test ([IO.File]::ReadAllText((Join-Path $target 'user-remnant.txt')) -eq 'must preserve entire old directory') 'Failure did not restore partial target.'
      } else {
        $result=RepairInstall $target $false $true
        AssertApp $target -Source
        Assert-Test ([IO.File]::ReadAllText((Join-Path $result.Backup 'previous-target\user-remnant.txt')) -eq 'must preserve entire old directory') 'Successful repair discarded old target remnants.'
        Assert-Test (-not (Test-Path -LiteralPath (Join-Path $target 'user-remnant.txt'))) 'Old target was merged into candidate instead of backed up separately.'
      }
    }
  }
} finally {
  $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser','Registry64')
  try {
    if ($registryRoot -notmatch '^Software\\YanAgentRepairTests\\[a-f0-9]{32}$') {throw 'Unsafe test registry cleanup'}
    $base.DeleteSubKeyTree($registryRoot,$false)
  } finally {$base.Dispose()}
  # Test artifacts remain available for failure investigation; no recursive delete.
  Write-Host "Fixture retained: $fixtureRoot"
}
Write-Host "$script:Passed tests passed; $($script:Failures.Count) failed."
if ($script:Failures.Count) { $script:Failures | ForEach-Object {Write-Host $_}; exit 1 }
