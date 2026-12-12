$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
Add-Type -AssemblyName System.Windows.Forms
$assembly=[Reflection.Assembly]::LoadFile((Join-Path $root 'dist\path-repair-1\Yan.Agent.Path.Repair.exe'))
$type=$assembly.GetType('Launcher')
$normalize=$type.GetMethod('Normalize',[Reflection.BindingFlags]'NonPublic,Static')
$quote=$type.GetMethod('Q',[Reflection.BindingFlags]'NonPublic,Static')
foreach($value in @('x:/yan agent','X:\yan agent',' "x:/yan agent/" ')){
  $actual=$normalize.Invoke($null,@($value))
  if($actual -ine 'X:\yan agent'){throw "Normalization failed: $actual"}
}
$form=[Activator]::CreateInstance($type,$true)
try {
  $fieldFlags=[Reflection.BindingFlags]'NonPublic,Instance'
  $target=$type.GetField('target',$fieldFlags).GetValue($form)
  $source=$type.GetField('source',$fieldFlags).GetValue($form)
  if($target.Text -ne ''){throw 'Destination was silently selected'}
  if($target.Items -contains $source){throw 'Current installation shown as historical candidate'}
}finally{$form.Dispose()}
$temp=Join-Path ([IO.Path]::GetTempPath()) ('yan-repair-boundary-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
# Exercise the actual launcher quoting through a Windows PowerShell child.
$probe=Join-Path $temp 'argument probe.ps1'
[IO.File]::WriteAllText($probe,'param([string]$RepairTo,[string]$ResultFile);[IO.File]::WriteAllText($ResultFile,$RepairTo)',[Text.Encoding]::UTF8)
$out=Join-Path $temp 'argument result.txt'
$exe=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$args='-NoProfile -ExecutionPolicy Bypass -File '+$quote.Invoke($null,@([string]$probe))+' -RepairTo '+$quote.Invoke($null,@('X:\yan agent'))+' -ResultFile '+$quote.Invoke($null,@([string]$out))
$p=Start-Process -FilePath $exe -ArgumentList $args -WindowStyle Hidden -Wait -PassThru
if($p.ExitCode -ne 0 -or [IO.File]::ReadAllText($out) -ne 'X:\yan agent'){throw 'Path argument was split'}
$result=Join-Path $temp 'owner-result.json'
& $exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'build\path-repair\Repair.ps1') -RepairTo 'X:/yan agent' -OwnerSid 'S-1-5-21-foreign-owner' -ResultFile $result
if($LASTEXITCODE -ne 1 -or (Get-Content -LiteralPath $result -Raw | ConvertFrom-Json).Error -notmatch '另一个 Windows 账号'){throw 'Foreign identity was not blocked before work'}
'PASS compiled launcher normalization, historical candidate separation, real child argument boundary, foreign identity guard'

