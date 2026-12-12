param([Parameter(Mandatory=$true)][string]$RegistryKey,
      [Parameter(Mandatory=$true)][string]$Target,
      [Parameter(Mandatory=$true)][string]$WorkDirectory,
      [switch]$ValidateOnly)
$ErrorActionPreference = 'Stop'
try {
  # Read the same 64-bit registry view as the x64 NSIS installer. Never accept
  # an arbitrary directory to delete; use the registered product uninstaller.
  $machine = [Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine', 'Registry64')
  $key = $machine.OpenSubKey($RegistryKey)
  if (-not $key) { exit 0 }
  $old = [string]$key.GetValue('InstallLocation')
  $key.Close()
  if (-not $old) { exit 0 }
  $old = [IO.Path]::GetFullPath($old).TrimEnd('\')
  $destination = [IO.Path]::GetFullPath($Target).TrimEnd('\')
  if ($old -ieq [IO.Path]::GetPathRoot($old).TrimEnd('\') -or
      $destination -ieq $old -or $destination.StartsWith($old + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Unsafe migration directory. The old installation was not removed.'
  }
  $uninstaller = Join-Path $old 'Uninstall Yan Agent.exe'
  if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'Registered old uninstaller is missing.' }
  if ($ValidateOnly) { exit 0 }
  if (-not (Test-Path -LiteralPath (Join-Path $Target 'Yan Agent.exe') -PathType Leaf)) { throw 'New application has not been extracted.' }
  $copy = Join-Path $WorkDirectory 'old-machine-uninstaller.exe'
  Copy-Item -LiteralPath $uninstaller -Destination $copy
  # _?= must be last and unquoted (NSIS convention). Only this subprocess
  # elevates; the new installer keeps the original Windows user's identity.
  $process = Start-Process -FilePath $copy -Verb RunAs -WindowStyle Hidden -ArgumentList "/S /allusers /KEEP_APP_DATA --updated _?=$old" -PassThru -Wait
  if ($process.ExitCode -ne 0) { throw "Old uninstaller failed: $($process.ExitCode)" }
  $remaining = $machine.OpenSubKey($RegistryKey)
  if ($remaining -and $remaining.GetValue('InstallLocation')) { throw 'Old machine registration still exists.' }
  exit 0
} catch {
  $log = Join-Path $env:TEMP 'yan-user-migration.log'
  "$(Get-Date -Format o) $($_.Exception.Message)" | Out-File -LiteralPath $log -Encoding utf8
  exit 1
}
