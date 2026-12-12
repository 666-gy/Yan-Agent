$ErrorActionPreference = 'Stop'
$assemblyPath = Join-Path $PSScriptRoot '..\build\setup-ui\YanSetupUI.exe'
$assembly = [Reflection.Assembly]::LoadFile([IO.Path]::GetFullPath($assemblyPath))
$method = $assembly.GetType('SetupUI').GetMethod('ReadInitialDirectory', [Reflection.BindingFlags]'NonPublic,Static')
if (-not $method) { throw 'SetupUI.ReadInitialDirectory is missing; rebuild the setup UI.' }
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('yan-setup-path-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($fixtureRoot) | Out-Null
function ReadDirectory([string]$File) { return $method.Invoke($null, [object[]]@($File)) }
try {
  foreach ($expected in @('D:\Yan Agent', ('E:\Apps\' + [char]0x71D5 + ' Agent'))) {
    $ini = Join-Path $fixtureRoot 'valid.ini'
    [IO.File]::WriteAllText($ini, "[Setup]`r`nInstallDir=$expected`r`n", [Text.Encoding]::Unicode)
    if ((ReadDirectory $ini) -cne $expected) { throw "Installer changed the selected path: $expected" }
  }
  foreach ($case in @('missing-file', 'missing-key', 'empty-value')) {
    $ini = Join-Path $fixtureRoot ($case + '.ini')
    if ($case -eq 'missing-key') { [IO.File]::WriteAllText($ini, "[Setup]`r`nVersion=2.0.0`r`n", [Text.Encoding]::Unicode) }
    if ($case -eq 'empty-value') { [IO.File]::WriteAllText($ini, "[Setup]`r`nInstallDir=`r`n", [Text.Encoding]::Unicode) }
    $failed = $false
    try { $null = ReadDirectory $ini } catch {
      if ($_.Exception.GetBaseException() -isnot [IO.IOException]) { throw }
      $failed = $true
    }
    if (-not $failed) { throw "Setup accepted $case instead of refusing an unknown installation path." }
  }
  Write-Output 'PASS: native setup preserves custom paths and rejects missing/empty path state (5 cases).'
} finally {
  # Only this newly created fixture directory is removed.
  $resolved = [IO.Path]::GetFullPath($fixtureRoot)
  $expectedParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
  if ([IO.Path]::GetDirectoryName($resolved) -ne $expectedParent -or [IO.Path]::GetFileName($resolved) -notlike 'yan-setup-path-*') { throw 'Unexpected fixture cleanup path' }
  Remove-Item -LiteralPath $resolved -Recurse -Force
}
