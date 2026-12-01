param(
    [Parameter(Mandatory = $true)]
    [string]$ProjectRoot
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = (Resolve-Path -LiteralPath $ProjectRoot).Path
$Candidates = @(
    (Join-Path $ProjectRoot '.venv\Scripts\python.exe'),
    (Join-Path $ProjectRoot 'venv\Scripts\python.exe'),
    (Join-Path $ProjectRoot 'env\Scripts\python.exe')
)
$Python = $null
foreach ($Candidate in $Candidates) {
    if (Test-Path -LiteralPath $Candidate -PathType Leaf) {
        $Python = $Candidate
        break
    }
}

if (-not $Python) {
    $PythonCommand = Get-Command python -ErrorAction SilentlyContinue
    if ($PythonCommand) {
        $Python = $PythonCommand.Source
    }
}

if ($Python) {
    Write-Host "Installing Ruff and ty with: $Python"
    & $Python -m pip install --upgrade ruff ty
} else {
    $Launcher = Get-Command py -ErrorAction SilentlyContinue
    if (-not $Launcher) {
        throw 'Python was not found. Create a project .venv or install Python, then rerun this script.'
    }
    Write-Host 'Installing Ruff and ty using the Python launcher (Python 3)...'
    & $Launcher.Source -3 -m pip install --upgrade ruff ty
}

if ($LASTEXITCODE -ne 0) {
    throw "Python tool installation failed with exit code $LASTEXITCODE."
}

Write-Host ''
Write-Host "Ruff and ty installation completed for project: $ProjectRoot"
Write-Host 'In Brisk, choose Tools > Refresh Project, then reopen a Python file.'
