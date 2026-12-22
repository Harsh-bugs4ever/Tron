param(
  [string]$Targets = "ufo,juice-shop",
  [string]$Until = "+6h"
)

$ErrorActionPreference = "Continue"
$maxRestarts = 20
$restarts = 0
$runsDir = Join-Path (Get-Location) "runs"
$watchdogLog = Join-Path $runsDir "watchdog.txt"

if (-not (Test-Path -Path $runsDir)) {
  New-Item -ItemType Directory -Path $runsDir | Out-Null
}

while ($true) {
  & pnpm.cmd tron run --targets $Targets --until $Until
  $exitCode = $LASTEXITCODE

  if ($exitCode -eq 0 -or $exitCode -eq 130) {
    Write-Host ("Tron finished with exit code {0}." -f $exitCode)
    exit $exitCode
  }

  $stamp = (Get-Date).ToString("o")
  Add-Content -Path $watchdogLog -Value ("{0} exit {1}" -f $stamp, $exitCode)

  if ($restarts -ge $maxRestarts) {
    Add-Content -Path $watchdogLog -Value ("{0} giving up after {1} restarts" -f $stamp, $maxRestarts)
    Write-Host ("Watchdog giving up after {0} restarts." -f $maxRestarts)
    exit $exitCode
  }

  $restarts += 1
  Start-Sleep -Seconds 30
}
