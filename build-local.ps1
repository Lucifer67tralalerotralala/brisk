param([string]$OutputDirectory = "release\BriskIDE")
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'build.ps1') -OutputDirectory $OutputDirectory -NoZip
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
