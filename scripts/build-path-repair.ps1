$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$output=Join-Path $root 'dist/path-repair-1'
New-Item -ItemType Directory -Force -Path $output | Out-Null
$framework=Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
& (Join-Path $framework 'csc.exe') /nologo /target:winexe /platform:x64 /optimize+ "/out:$output\Yan.Agent.Path.Repair.exe" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /reference:Microsoft.CSharp.dll "/win32manifest:$root\build\setup-ui\app.manifest" "/win32icon:$root\renderer\assets\logo-light.ico" "/resource:$root\build\path-repair\Repair.ps1,Repair.ps1" "/resource:$root\lib\update-install.ps1,update-install.ps1" "$root\build\path-repair\Launcher.cs"
if($LASTEXITCODE -ne 0){throw 'Repair executable build failed'}
Get-FileHash -LiteralPath "$output\Yan.Agent.Path.Repair.exe" -Algorithm SHA256
