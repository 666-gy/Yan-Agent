param([switch]$MachineCleanup, [switch]$MachineRestore, [string]$ExpectedMachinePath, [string]$Backup, [string]$RepairTo, [switch]$CleanAllUsers, [switch]$AllowExistingTarget, [string]$RecoverJournal, [string]$RecycleSource, [string]$ExpectedTarget, [string]$ResultFile, [string]$OwnerSid)
$ErrorActionPreference = 'Stop'
$script:ProductKey = 'Software\00fe455a-5df6-52f1-b09f-1a60c8c11163'
$script:UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\00fe455a-5df6-52f1-b09f-1a60c8c11163'
$script:ProtocolKey = 'Software\Classes\yanagent'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName Microsoft.VisualBasic

function FullPath([string]$Value) {
  $Value = $Value.Trim().Trim('"').Replace('/','\')
  if ([string]::IsNullOrWhiteSpace($Value) -or $Value -notmatch '^[A-Za-z]:\\' -or $Value -match '["\r\n]') { throw '请选择本机磁盘中的完整文件夹路径。' }
  return [IO.Path]::GetFullPath($Value).TrimEnd('\')
}
function SamePath([string]$A, [string]$B) { return $A.Trim('"').TrimEnd('\') -ieq $B.Trim('"').TrimEnd('\') }
function Overlaps([string]$A, [string]$B) { return (SamePath $A $B) -or $A.StartsWith($B + '\',[StringComparison]::OrdinalIgnoreCase) -or $B.StartsWith($A + '\',[StringComparison]::OrdinalIgnoreCase) }
function EnsureDirectory([string]$Path) {
  # PowerShell 5.1 New-Item -Force on an existing drive root throws.
  # Directory.CreateDirectory is idempotent, literal and accepts drive roots.
  [IO.Directory]::CreateDirectory($Path) | Out-Null
}
function AssertPlainPath([string]$Path) {
  $cursor = $Path
  while ($cursor) {
    if ((Test-Path -LiteralPath $cursor) -and ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "不支持符号链接或目录联接，请选择实际目录：$cursor" }
    $cursor = [IO.Path]::GetDirectoryName($cursor)
  }
}
function ReadInstall([Microsoft.Win32.RegistryHive]$Hive) {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive,'Registry64')
  try { $key = $base.OpenSubKey($script:ProductKey); if ($key) { try { return [string]$key.GetValue('InstallLocation','') } finally { $key.Dispose() } }; return '' } finally { $base.Dispose() }
}
function AssertApp([string]$Directory, [switch]$Source) {
  AssertPlainPath $Directory
  foreach ($name in @('Yan Agent.exe','Uninstall Yan Agent.exe','resources\app.asar','resources\app.asar.unpacked\lib\build-manifest.json')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Directory $name) -PathType Leaf)) { throw "不是完整的 Yan Agent 安装：$Directory（缺少 $name）" }
  }
  $manifest = Get-Content -LiteralPath (Join-Path $Directory 'resources\app.asar.unpacked\lib\build-manifest.json') -Raw | ConvertFrom-Json
  if ($Source -and $manifest.version -notin @('1.8.1-beta.1','2.0.0-beta.1-rc.1')) { throw "此修复程序针对 1.8.1 Beta1 / 2.0.0 Beta1-RC1，检测到 $($manifest.version)。没有更改安装。" }
}
function CopyVerified([string]$From, [string]$To) {
  AssertPlainPath $From
  New-Item -ItemType Directory -Path $To -Force | Out-Null
  foreach ($entry in Get-ChildItem -LiteralPath $From -Force) {
    if ($script:StatusBox) {[Windows.Forms.Application]::DoEvents()}
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "备份遇到目录联接，已停止且未修改原文件：$($entry.FullName)" }
    $dest = Join-Path $To $entry.Name
    if ($entry.PSIsContainer) { CopyVerified $entry.FullName $dest }
    else {
      [IO.File]::Copy($entry.FullName,$dest,$false)
      if ((Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash) { throw "文件校验失败：$($entry.FullName)" }
    }
  }
}
function ExportRegistry([string]$Hive, [string]$Key, [string]$File) {
  if ((RunReg ('export "'+$Hive+'\'+$Key+'" "'+$File+'" /y')) -eq 0) { return $true }
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($(if($Hive -eq 'HKCU'){'CurrentUser'}else{'LocalMachine'}),'Registry64')
  try { $present = $base.OpenSubKey($Key); if ($present) { $present.Dispose(); throw "无法备份注册信息：$Hive\$Key" } } finally { $base.Dispose() }
  return $false
}
function RunReg([string]$Arguments) {
  $info=New-Object Diagnostics.ProcessStartInfo
  $info.FileName="$env:SystemRoot\System32\reg.exe";$info.Arguments=$Arguments
  $info.UseShellExecute=$false;$info.CreateNoWindow=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
  $process=[Diagnostics.Process]::Start($info)
  $stdout=$process.StandardOutput.ReadToEndAsync();$stderr=$process.StandardError.ReadToEndAsync()
  $process.WaitForExit();$stdout.Wait();$stderr.Wait();$code=$process.ExitCode;$process.Dispose()
  return $code
}
function RestoreRegistry($Snapshots) {
  foreach ($snapshot in $Snapshots) {
    if ($snapshot.Key -notin @($script:ProductKey,$script:UninstallKey,$script:ProtocolKey)) {throw '恢复注册项不在允许范围内。'}
    if ($snapshot.Exists) { AssertRegistryFile $snapshot }
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($(if($snapshot.Hive -eq 'HKCU'){'CurrentUser'}else{'LocalMachine'}),'Registry64')
    try { $base.DeleteSubKeyTree($snapshot.Key,$false) } finally { $base.Dispose() }
    if ($snapshot.Exists) {
      if ((RunReg ('import "'+$snapshot.File+'"')) -ne 0) { throw "无法恢复注册备份：$($snapshot.File)" }
    }
  }
}
function AssertRegistryFile($Snapshot) {
  $hive=if($Snapshot.Hive -eq 'HKCU'){'HKEY_CURRENT_USER'}elseif($Snapshot.Hive -eq 'HKLM'){'HKEY_LOCAL_MACHINE'}else{throw '恢复注册表范围不合法。'}
  $text=[IO.File]::ReadAllText($Snapshot.File)
  if(-not $text.StartsWith('Windows Registry Editor Version 5.00')){throw '无效的注册备份格式。'}
  $allowed=$hive+'\'+$Snapshot.Key
  foreach($line in $text -split "`n") {
    $line=$line.Trim()
    if($line.StartsWith('[')) {
      if(-not $line.EndsWith(']')){throw '无效的注册备份内容。'}
      $key=$line.Substring(1,$line.Length-2)
      if($key -ine $allowed -and -not $key.StartsWith($allowed+'\',[StringComparison]::OrdinalIgnoreCase)){throw '注册备份包含产品范围以外的键，已停止恢复。'}
    }
  }
}
function AssertLinkSnapshot($Link,[string]$Folder,[bool]$Machine) {
  $file=FullPath $Link.Path;$copy=FullPath $Link.Backup;AssertPlainPath $file;AssertPlainPath $copy
  if((Split-Path -Parent $copy) -ne $Folder -or [IO.Path]::GetExtension($file) -ine '.lnk'){throw '快捷方式备份不合法。'}
  $special=if($Machine){@('CommonDesktopDirectory','CommonPrograms')}else{@('Desktop','Programs')}
  $allowed=$false
  foreach($name in $special){$root=[Environment]::GetFolderPath($name);if($file.StartsWith($root.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){$allowed=$true}}
  if(-not $allowed){throw '快捷方式位置不在允许范围内。'}
}
function PathValue([string]$Hive) {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($(if($Hive -eq 'HKCU'){'CurrentUser'}else{'LocalMachine'}),'Registry64')
  $keyName = if($Hive -eq 'HKCU'){'Environment'}else{'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'}
  try {
    $key = $base.OpenSubKey($keyName)
    try {
      $exists = $key.GetValueNames() -contains 'Path'
      return @{Hive=$Hive;Key=$keyName;Exists=$exists;Value=$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);Kind=$(if($exists){[int]$key.GetValueKind('Path')}else{2})}
    } finally {$key.Dispose()}
  } finally {$base.Dispose()}
}
function SetPathValue($Snapshot, [string]$Value, [switch]$Restore) {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($(if($Snapshot.Hive -eq 'HKCU'){'CurrentUser'}else{'LocalMachine'}),'Registry64')
  try { $key = $base.CreateSubKey($Snapshot.Key); try {
    if ($Restore -and -not $Snapshot.Exists) {$key.DeleteValue('Path',$false)} else {$key.SetValue('Path',$Value,[Microsoft.Win32.RegistryValueKind]$Snapshot.Kind)}
  } finally {$key.Dispose()} } finally {$base.Dispose()}
}
function ReplacePath([string]$Value, [string[]]$Old, [string]$New, [bool]$IncludeNew) {
  $items = @($Value -split ';' | Where-Object { $item=$_; -not @($Old | Where-Object {$_ -and (SamePath $item $_)}).Count })
  if ($IncludeNew -and -not @($items | Where-Object {SamePath $_ $New}).Count) {$items += $New}
  return $items -join ';'
}
function MakeShortcut([string]$File, [string]$Target) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $File) | Out-Null
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut($File)
  $link.TargetPath = Join-Path $Target 'Yan Agent.exe'; $link.WorkingDirectory = $Target
  $link.Arguments = ''; $link.IconLocation = (Join-Path $Target 'resources\app.asar.unpacked\renderer\assets\logo-icons.dll') + ',1'
  $link.Save()
  $check = $shell.CreateShortcut($File)
  if (-not (SamePath $check.TargetPath (Join-Path $Target 'Yan Agent.exe'))) {throw '快捷方式校验失败'}
}
function Recycle([string]$Directory) {
  AssertPlainPath $Directory
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($Directory,[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
}
function Status([string]$Text) { if ($ResultFile) {[Console]::WriteLine($Text);[IO.File]::AppendAllText($ResultFile+'.progress',$Text+[Environment]::NewLine,[Text.Encoding]::UTF8)}
  if ($script:LogFile) { "$(Get-Date -Format o) $Text" | Add-Content -LiteralPath $script:LogFile -Encoding UTF8 }
  if ($script:StatusBox) { $script:StatusBox.AppendText($Text + "`r`n"); [Windows.Forms.Application]::DoEvents() }
}
function SaveJournal($Value,[string]$File) {
  $temporary=$File+'.new';$Value | Export-Clixml -LiteralPath $temporary
  if(Test-Path -LiteralPath $File){[IO.File]::Replace($temporary,$File,$File+'.previous')}else{[IO.File]::Move($temporary,$File)}
}

# This elevated phase never writes HKCU or touches application/user files. It
# only retires the exact, rechecked machine registration and its launch entries.
function CleanMachine([string]$Expected, [string]$Folder) {
  $actual = ReadInstall LocalMachine
  if (-not $actual -or -not (SamePath $actual $Expected)) {throw '全用户安装注册已变化，停止清理。'}
  $snaps=@(); $savedLinks=@(); $machinePath=PathValue HKLM
  try {
    foreach($key in @($script:ProductKey,$script:UninstallKey)) {
      $file=Join-Path $Folder ('machine-' + $snaps.Count + '.reg')
      $snaps+=@{Hive='HKLM';Key=$key;File=$file;Exists=(ExportRegistry HKLM $key $file)}
    }
    $shell=New-Object -ComObject WScript.Shell
    foreach($special in @('CommonDesktopDirectory','CommonPrograms')) {
      $baseDir=[Environment]::GetFolderPath($special)
      foreach($linkFile in Get-ChildItem -LiteralPath $baseDir -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue) {
        $link=$shell.CreateShortcut($linkFile.FullName)
        if (SamePath $link.TargetPath (Join-Path $Expected 'Yan Agent.exe')) {
          $copy=Join-Path $Folder ('common-' + $savedLinks.Count + '.lnk'); [IO.File]::Copy($linkFile.FullName,$copy)
          $savedLinks+=@{Path=$linkFile.FullName;Backup=$copy}
        }
      }
    }
    @{Registry=$snaps;Path=$machinePath;Links=$savedLinks} | Export-Clixml -LiteralPath (Join-Path $Folder 'machine-snapshot.xml')
    $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine','Registry64')
    try { $base.DeleteSubKeyTree($script:ProductKey,$false);$base.DeleteSubKeyTree($script:UninstallKey,$false) } finally {$base.Dispose()}
    SetPathValue $machinePath (ReplacePath $machinePath.Value @($Expected) '' $false)
    foreach($link in $savedLinks) { [IO.File]::Delete($link.Path) }
  } catch {
    RestoreRegistry $snaps; SetPathValue $machinePath $machinePath.Value -Restore
    foreach($link in $savedLinks) {[IO.File]::Copy($link.Backup,$link.Path,$true)}
    throw
  }
}

function RecoverTransaction($Journal) {
  $j=Import-Clixml -LiteralPath $Journal
  if ($j.State -eq 'Complete') {throw '此修复已经完成，无需恢复中断现场。'}
  # Recovery input is an application-generated local journal. Validate paths
  # and identity before restoring anything from it.
  if ($j.Owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) {throw '请用原 Windows 账号执行恢复。'}
  foreach($p in @($j.Source,$j.Target,$j.Backup)) {AssertPlainPath (FullPath $p)}
  if ((Split-Path -Parent $Journal) -ne $j.Backup) {throw '恢复记录目录不匹配。'}
  if (Overlaps $j.Source $j.Target) {throw '恢复记录中的源/目标目录冲突。'}
  if (Overlaps $j.Source $j.Backup) {throw '恢复记录中的备份目录冲突。'}
  foreach ($snapshot in $j.Registry) {
    if ($snapshot.Hive -ne 'HKCU' -or $snapshot.Key -notin @($script:ProductKey,$script:UninstallKey,$script:ProtocolKey) -or (Split-Path -Parent $snapshot.File) -ne $j.Backup) {throw '恢复记录的注册项不合法。'}
  }
  if ($j.Path.Hive -ne 'HKCU' -or $j.Path.Key -ne 'Environment') {throw '恢复记录的 PATH 不合法。'}
  foreach($link in $j.Links){AssertLinkSnapshot $link $j.Backup $false}
  # A machine cleanup may have completed just before the normal parent exited.
  # Restore that phase first, under elevation, before rolling back user state.
  $machineSnapshot=Join-Path $j.Backup 'machine-snapshot.xml'
  if ((Test-Path -LiteralPath $machineSnapshot) -and -not (ReadInstall LocalMachine)) {
    $args='-NoProfile -ExecutionPolicy Bypass -File "'+$PSCommandPath+'" -MachineRestore -ExpectedMachinePath "'+$j.Machine+'" -Backup "'+$j.Backup+'"'
    $elevated=Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList $args -Verb RunAs -WindowStyle Hidden -PassThru -Wait
    if($elevated.ExitCode -ne 0){throw '管理员恢复尚未完成；已保留现有安装，请再次点击恢复。'}
  }
  RestoreRegistry $j.Registry; SetPathValue $j.Path $j.Path.Value -Restore
  foreach($link in $j.Links) {
    if($link.Exists){[IO.File]::Copy($link.Backup,$link.Path,$true)}elseif(Test-Path -LiteralPath $link.Path){[IO.File]::Delete($link.Path)}
  }
  # The candidate carries a transaction marker before any rename. This covers
  # interruption between moving the directory and flushing the journal.
  $marker=Join-Path $j.Target '.yan-path-repair-id'
  $isCandidate=(Test-Path -LiteralPath $marker) -and ((Get-Content -LiteralPath $marker -Raw).Trim() -eq $j.Id)
  if ($isCandidate) { [IO.Directory]::Move($j.Target,(Join-Path $j.Backup ('failed-target-' + [Guid]::NewGuid().ToString('N')))) }
  if (Test-Path -LiteralPath (Join-Path $j.Backup 'previous-target')) {[IO.Directory]::Move((Join-Path $j.Backup 'previous-target'),$j.Target)}
  $j.State='RolledBack';SaveJournal $j $Journal
}

function RepairInstall([string]$Destination, [bool]$CleanAllUsers, [bool]$AllowExistingTarget = $false) {
  $source=FullPath (ReadInstall CurrentUser); $target=FullPath $Destination; $machine=ReadInstall LocalMachine
  AssertApp $source -Source; AssertPlainPath $target
  if(Overlaps $source $target){throw '目标必须与当前安装分开，不能是当前目录或其父子目录。'}
  $profile=[Environment]::GetFolderPath('UserProfile');$appData=Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'yan-agent'
  foreach($reserved in @([IO.Path]::GetPathRoot($target),$profile,[Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('MyDocuments'),[Environment]::GetFolderPath('ProgramFiles'),[Environment]::GetFolderPath('ProgramFilesX86'))) {
    if($reserved -and (SamePath $target $reserved)){throw '请选择专门用于 Yan Agent 的子文件夹，不能使用磁盘根目录或系统/个人文件夹本身。'}
  }
  foreach($reserved in @($appData,[Environment]::GetFolderPath('Windows'))) {if(Overlaps $target $reserved){throw '不能将软件安装到用户数据目录或 Windows 目录。'}}
  if($machine -and -not $CleanAllUsers){throw '检测到全用户残留，请确认界面上的清理选项后再修复。'}
  # The explicitly selected destination overrides stale machine registration.
  if(Test-Path -LiteralPath $target) {
    if(@(Get-ChildItem -LiteralPath $target -Force).Count -and -not $AllowExistingTarget){AssertApp $target}
  }
  foreach($process in Get-Process -Name 'Yan Agent' -ErrorAction SilentlyContinue) {
    if(-not $process.HasExited){throw '请先退出 Yan Agent（包括托盘），然后再次点击修复。程序不会强制结束正在工作的会话。'}
  }
  $parent=Split-Path -Parent $target; EnsureDirectory $parent
  $backup=Join-Path $parent ('Yan-Agent-修复备份-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0,6))
  $sourceSize=(Get-ChildItem -LiteralPath $source -File -Recurse | Measure-Object Length -Sum).Sum
  $dataSize=0
  $data=Join-Path $appData 'YanData'
  if(Test-Path -LiteralPath $data){$dataSize=(Get-ChildItem -LiteralPath $data -File -Recurse | Measure-Object Length -Sum).Sum}
  $drive=New-Object IO.DriveInfo([IO.Path]::GetPathRoot($target))
  if($drive.AvailableFreeSpace -lt (2*$sourceSize+$dataSize+256MB)){throw '目标磁盘空间不足，备份和修复不会开始。请选择空间充足的磁盘。'}
  New-Item -ItemType Directory -Path $backup | Out-Null
  $script:LogFile=Join-Path $backup 'repair.log'
  Status "备份位置：$backup"
  Status '正在自动备份配置、会话及 YanData（不修改原数据）…'
  if(Test-Path -LiteralPath $data){CopyVerified $data (Join-Path $backup 'YanData')}
  New-Item -ItemType Directory -Path (Join-Path $backup 'profile-files') | Out-Null
  foreach($file in Get-ChildItem -LiteralPath $appData -File -ErrorAction SilentlyContinue | Where-Object {$_.Extension -eq '.json' -or $_.Name -in @('Preferences','Local State')}) {
    [IO.File]::Copy($file.FullName,(Join-Path $backup ('profile-files\'+$file.Name)))
  }
  Status '正在备份完整应用并逐文件校验…'
  CopyVerified $source (Join-Path $backup 'original-app')
  $stage=Join-Path $backup 'candidate-app';CopyVerified (Join-Path $backup 'original-app') $stage
  # Preserve the user's app version; only replace the known broken update helper.
  [IO.File]::Copy((Join-Path $PSScriptRoot 'update-install.ps1'),(Join-Path $stage 'resources\app.asar.unpacked\lib\update-install.ps1'),$true)
  # Give the original user write access to this dedicated application tree,
  # including when its parent grants write access only to administrators.
  if($OwnerSid){
    $acl=Get-Acl -LiteralPath $stage
    $sid=New-Object Security.Principal.SecurityIdentifier($OwnerSid)
    $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,'Modify','ContainerInherit, ObjectInherit','None','Allow')
    $acl.AddAccessRule($rule);Set-Acl -LiteralPath $stage -AclObject $acl
  }
  AssertApp $stage -Source
  if(-not(SamePath (ReadInstall CurrentUser) $source)){throw '备份期间安装位置发生变化。原安装未被修改，请重新打开修复程序。'}
  if(@(Get-Process -Name 'Yan Agent' -ErrorAction SilentlyContinue).Count){throw "备份期间 Yan Agent 又被打开。原安装未修改，备份已保留在 $backup。请退出后重试。"}
  $snapshots=@();foreach($key in @($script:ProductKey,$script:UninstallKey,$script:ProtocolKey)) {
    $file=Join-Path $backup ('user-'+$snapshots.Count+'.reg');$snapshots+=@{Hive='HKCU';Key=$key;File=$file;Exists=(ExportRegistry HKCU $key $file)}
  }
  $userBase=[Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser','Registry64')
  try {$install=$userBase.OpenSubKey($script:ProductKey);try {$addPath=[int]$install.GetValue('AddToPath',1)}finally{$install.Dispose()}}finally{$userBase.Dispose()}
  $links=@();$shell=New-Object -ComObject WScript.Shell
  $linkPaths=@([IO.Path]::Combine([Environment]::GetFolderPath('Desktop'),'Yan Agent.lnk'),[IO.Path]::Combine([Environment]::GetFolderPath('Programs'),'Yan Agent.lnk'))
  foreach($special in @('Desktop','Programs')) {
    foreach($lnk in Get-ChildItem -LiteralPath ([Environment]::GetFolderPath($special)) -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue) {
      $candidate=$shell.CreateShortcut($lnk.FullName)
      if(SamePath $candidate.TargetPath (Join-Path $source 'Yan Agent.exe')){$linkPaths+=$lnk.FullName}
    }
  }
  foreach($lnk in ($linkPaths | Select-Object -Unique)) {
    $exists=Test-Path -LiteralPath $lnk;$copy=Join-Path $backup ('shortcut-'+$links.Count+'.lnk')
    if($exists){[IO.File]::Copy($lnk,$copy)}
    $links+=@{Path=$lnk;Backup=$copy;Exists=$exists}
  }
  $id=[Guid]::NewGuid().ToString('N')
  Set-Content -LiteralPath (Join-Path $stage '.yan-path-repair-id') -Value $id -Encoding ASCII
  $j=@{Id=$id;Owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;Source=$source;Target=$target;Backup=$backup;Machine=$machine;Registry=$snapshots;Path=(PathValue HKCU);Links=$links;State='Prepared';Switched=$false}
  $journal=Join-Path $backup 'transaction.xml';SaveJournal $j $journal
  $machineCommitted=$false
  try {
    Status '备份校验完成，正在切换安装位置和启动入口…'
    $j.State='Switching';SaveJournal $j $journal
    if(Test-Path -LiteralPath $target){[IO.Directory]::Move($target,(Join-Path $backup 'previous-target'))}
    [IO.Directory]::Move($stage,$target);$j.Switched=$true;SaveJournal $j $journal
    $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser','Registry64')
    try {
      $key=$base.CreateSubKey($script:ProductKey);$key.SetValue('InstallLocation',$target);$key.Dispose()
      $key=$base.CreateSubKey($script:UninstallKey)
      $uninstall='"'+(Join-Path $target 'Uninstall Yan Agent.exe')+'" /currentuser'
      $key.SetValue('UninstallString',$uninstall);$key.SetValue('QuietUninstallString',$uninstall+' /S');$key.SetValue('DisplayIcon',(Join-Path $target 'Yan Agent.exe')+',0');$key.Dispose()
      $key=$base.CreateSubKey($script:ProtocolKey);$key.SetValue('','URL:yanagent');$key.SetValue('URL Protocol','');$key.Dispose()
      $key=$base.CreateSubKey($script:ProtocolKey+'\shell\open\command');$key.SetValue('','"'+(Join-Path $target 'Yan Agent.exe')+'" "%1"');$key.Dispose()
      $key=$base.CreateSubKey($script:ProtocolKey+'\DefaultIcon');$key.SetValue('',(Join-Path $target 'Yan Agent.exe')+',0');$key.Dispose()
    } finally {$base.Dispose()}
    SetPathValue $j.Path (ReplacePath $j.Path.Value @($source,$machine) $target ($addPath -eq 1))
    foreach($link in $links){MakeShortcut $link.Path $target}
    AssertApp $target -Source
    if(-not(SamePath (ReadInstall CurrentUser) $target)){throw '安装注册校验失败'}
    if($machine) {
      Status '正在请求一次管理员授权，清理已确认的全用户残留注册…'
      $args='-NoProfile -ExecutionPolicy Bypass -File "'+$PSCommandPath+'" -MachineCleanup -ExpectedMachinePath "'+$machine+'" -Backup "'+$backup+'"'
      $elevated=Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList $args -Verb RunAs -WindowStyle Hidden -PassThru -Wait
      if($elevated.ExitCode -ne 0 -or (ReadInstall LocalMachine)){throw '管理员清理未完成，正在恢复原来的安装入口。'}
      $machineCommitted=$true
    }
    $j.State='Complete';SaveJournal $j $journal
    Status "修复完成：$target。原配置和聊天记录位置未改变。"
  } catch {
    $failure=$_.Exception.Message
    if(-not $machineCommitted){Status '修复未完成，正在自动恢复原安装入口…';RecoverTransaction $journal}
    throw "$failure`n自动备份与恢复记录：$backup"
  }
  try {Recycle $source;Status '原来的多余安装已送入回收站。'} catch {Status "新目录已修复成功，原安装暂时无法送入回收站：$($_.Exception.Message)。备份仍保留，可关闭占用后使用清理按钮重试。"}
  return @{Target=$target;Source=$source;Backup=$backup;Journal=$journal}
}

if($MachineCleanup) {
  try {CleanMachine (FullPath $ExpectedMachinePath) (FullPath $Backup);exit 0} catch {$_ | Out-File -LiteralPath (Join-Path $Backup 'machine-error.txt');exit 1}
}
if($MachineRestore) {
  try {
    $snapshot=Import-Clixml -LiteralPath (Join-Path $Backup 'machine-snapshot.xml')
    if(ReadInstall LocalMachine){throw '全用户注册已经存在，停止覆盖恢复。'}
    foreach($reg in $snapshot.Registry){if($reg.Hive -ne 'HKLM' -or $reg.Key -notin @($script:ProductKey,$script:UninstallKey) -or (Split-Path -Parent $reg.File) -ne $Backup){throw '恢复记录不合法'}}
    if($snapshot.Path.Hive -ne 'HKLM' -or $snapshot.Path.Key -ne 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'){throw '系统 PATH 恢复记录不合法'}
    foreach($link in $snapshot.Links){AssertLinkSnapshot $link $Backup $true}
    RestoreRegistry $snapshot.Registry;SetPathValue $snapshot.Path $snapshot.Path.Value -Restore
    foreach($link in $snapshot.Links){[IO.File]::Copy($link.Backup,$link.Path,$true)}
    if(-not(SamePath (ReadInstall LocalMachine) $ExpectedMachinePath)){throw '恢复结果不一致'}
    exit 0
  }catch{$_ | Out-File -LiteralPath (Join-Path $Backup 'machine-error.txt');exit 1}
}
if($MyInvocation.InvocationName -eq '.') {return}
if($ResultFile) {
  [Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
  try {
    if($OwnerSid -and $OwnerSid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value){throw '管理员授权使用了另一个 Windows 账号，已停止，未修改任何安装或配置。请使用当前账号的管理员授权。'}
    if($RepairTo){$result=RepairInstall $RepairTo ([bool]$CleanAllUsers) ([bool]$AllowExistingTarget)}
    elseif($RecoverJournal){RecoverTransaction $RecoverJournal;Status '已恢复中断前的安装入口。';$result=@{Recovered=$true}}
    elseif($RecycleSource){
      $src=FullPath $RecycleSource;$dst=FullPath $ExpectedTarget
      if((Overlaps $src $dst) -or -not(SamePath (ReadInstall CurrentUser) $dst)){throw '当前安装路径不一致，不能清理。'}
      AssertApp $src -Source;AssertApp $dst -Source;Recycle $src;Status '原安装已送入回收站。';$result=@{Recycled=$true}
    }else{throw '请选择修复操作'}
    $result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $ResultFile -Encoding UTF8
    exit 0
  }catch{
    $failure=$_
    Status $failure.Exception.Message
    Status ("诊断位置："+$failure.ScriptStackTrace)
    @{Error=$failure.Exception.Message;Details=$failure.ScriptStackTrace} | ConvertTo-Json | Set-Content -LiteralPath $ResultFile -Encoding UTF8
    exit 1
  }
}
