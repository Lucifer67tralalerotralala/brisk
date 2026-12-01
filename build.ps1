param(
  [string]$OutputDirectory = "release\BriskIDE",
  [switch]$NoZip
)
$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

function Invoke-Checked([string]$Executable, [string[]]$Arguments) {
  & $Executable @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Executable failed with exit code $LASTEXITCODE" }
}

if (-not (Test-Path '.\node_modules\electron\dist\electron.exe')) {
  throw 'Electron runtime is missing. Run npm install once, then build again.'
}
if (-not (Test-Path '.\node_modules\esbuild\bin\esbuild')) {
  throw 'esbuild is missing. Run npm install once, then build again.'
}

Write-Host '[1/5] Bundling the renderer…'
Invoke-Checked 'npm.cmd' @('run', 'build:renderer')

$OutputPath = [System.IO.Path]::GetFullPath((Join-Path $ProjectRoot $OutputDirectory))
$Parent = Split-Path -Parent $OutputPath
New-Item -ItemType Directory -Force -Path $Parent | Out-Null
if (Test-Path $OutputPath) { Remove-Item -Recurse -Force $OutputPath }
New-Item -ItemType Directory -Force -Path $OutputPath | Out-Null

Write-Host '[2/5] Copying the Electron portable runtime…'
$Runtime = Join-Path $ProjectRoot 'node_modules\electron\dist'
Get-ChildItem -LiteralPath $Runtime -Force | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination $OutputPath -Recurse -Force
}
$ElectronExe = Join-Path $OutputPath 'electron.exe'
$BriskExe = Join-Path $OutputPath 'BriskIDE.exe'
if (-not (Test-Path $ElectronExe)) { throw 'Electron executable was not copied.' }
Move-Item -LiteralPath $ElectronExe -Destination $BriskExe -Force

Write-Host '[3/5] Installing the Brisk application files…'
$Resources = Join-Path $OutputPath 'resources'
$AppFolder = Join-Path $Resources 'app'
New-Item -ItemType Directory -Force -Path $AppFolder | Out-Null
$AppSource = Join-Path $AppFolder 'src'
New-Item -ItemType Directory -Force -Path $AppSource | Out-Null
Copy-Item -Path (Join-Path $ProjectRoot 'src\*') -Destination $AppSource -Recurse -Force
Copy-Item -LiteralPath (Join-Path $ProjectRoot 'package.json') -Destination $AppFolder -Force
Copy-Item -LiteralPath (Join-Path $ProjectRoot 'README.md') -Destination $OutputPath -Force
Copy-Item -LiteralPath (Join-Path $ProjectRoot 'LICENSE-MIT') -Destination $OutputPath -Force
Copy-Item -LiteralPath (Join-Path $ProjectRoot 'LICENSE-APACHE') -Destination $OutputPath -Force
Copy-Item -LiteralPath (Join-Path $ProjectRoot 'icon.ico') -Destination (Join-Path $Resources 'icon.ico') -Force
$ScriptsSource = Join-Path $ProjectRoot 'scripts'
if (Test-Path -LiteralPath $ScriptsSource -PathType Container) {
  $ScriptsOutput = Join-Path $OutputPath 'scripts'
  New-Item -ItemType Directory -Force -Path $ScriptsOutput | Out-Null
  Copy-Item -Path (Join-Path $ScriptsSource '*') -Destination $ScriptsOutput -Recurse -Force
}
$DocsSource = Join-Path $ProjectRoot 'docs'
if (Test-Path -LiteralPath $DocsSource -PathType Container) {
  $DocsOutput = Join-Path $OutputPath 'docs'
  New-Item -ItemType Directory -Force -Path $DocsOutput | Out-Null
  Copy-Item -Path (Join-Path $DocsSource '*') -Destination $DocsOutput -Recurse -Force
}
$DefaultAsar = Join-Path $Resources 'default_app.asar'
if (Test-Path $DefaultAsar) { Remove-Item -LiteralPath $DefaultAsar -Force }

# Chromium's en-US locale is retained; other locale packs are not needed by this build.
$Locales = Join-Path $OutputPath 'locales'
if (Test-Path $Locales) {
  Get-ChildItem -LiteralPath $Locales -Directory | Where-Object { $_.Name -ne 'en-US' } | Remove-Item -Recurse -Force
}

Write-Host '[4/5] Writing launch helpers…'
@'
@echo off
setlocal
start "" "%~dp0BriskIDE.exe" %*
'@ | Set-Content -Encoding ASCII (Join-Path $OutputPath 'Run Brisk.cmd')
@'
@echo off
setlocal
set PYLITE_SOFTWARE=1
start "" "%~dp0BriskIDE.exe" %*
'@ | Set-Content -Encoding ASCII (Join-Path $OutputPath 'Run Brisk (Software Mode).cmd')

if (-not $NoZip) {
  Write-Host '[5/5] Creating a portable ZIP…'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $ZipPath = "${OutputPath}-portable-win32-x64.zip"
  if (Test-Path $ZipPath) { Remove-Item -LiteralPath $ZipPath -Force }
  [System.IO.Compression.ZipFile]::CreateFromDirectory($OutputPath, $ZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $true)
  Write-Host "Portable ZIP: $ZipPath"
} else {
  Write-Host '[5/5] ZIP skipped by request.'
}
Write-Host "Portable folder: $OutputPath"
Write-Host 'No installer or administrator privileges are required.'
