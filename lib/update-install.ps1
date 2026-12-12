param([Parameter(Mandatory=$true)][string]$Installer,
      [Parameter(Mandatory=$true)][string]$ExpectedSha512,
      [Parameter(Mandatory=$true)][int]$ParentProcessId,
      [Parameter(Mandatory=$true)][string]$PreviousExecutable)
$ErrorActionPreference = 'Stop'
$logPath = Join-Path (Split-Path -LiteralPath $Installer) 'install-update.log'
try {
  $parent = Get-Process -Id $ParentProcessId -ErrorAction SilentlyContinue
  if ($parent -and -not $parent.WaitForExit(120000)) { throw 'Yan Agent did not exit within 120 seconds. Installation was not started.' }
  $stream = [IO.File]::OpenRead($Installer)
  $hash = [Security.Cryptography.SHA512]::Create()
  try { $actual = [Convert]::ToBase64String($hash.ComputeHash($stream)) }
  finally { $stream.Dispose(); $hash.Dispose() }
  if ($actual -cne $ExpectedSha512) { throw 'Installer checksum changed. Installation was not started.' }
  $installationDirectory = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($PreviousExecutable))
  # electron-builder re-parses /D with StdUtils.GetParameter, which needs a
  # quoted value for spaces. Keep /D last and pin it to the running application.
  $process = Start-Process -FilePath $Installer -ArgumentList "/S --updated --force-run /D=`"$installationDirectory`"" -WindowStyle Hidden -PassThru -Wait
  if ($process.ExitCode -ne 0) { throw "Installer exited with code $($process.ExitCode)." }
  "$(Get-Date -Format o) Installation succeeded." | Out-File -LiteralPath $logPath -Encoding utf8
} catch {
  "$(Get-Date -Format o) $($_.Exception.Message)" | Out-File -LiteralPath $logPath -Encoding utf8
  Add-Type -AssemblyName System.Windows.Forms
  [System.Windows.Forms.MessageBox]::Show("Update failed. Please retry the downloaded installer. Details: $logPath", 'Yan Agent') | Out-Null
  if (Test-Path -LiteralPath $PreviousExecutable) { Start-Process -FilePath $PreviousExecutable }
  exit 1
}
