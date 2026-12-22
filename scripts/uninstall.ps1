param(
  [switch]$Purge
)

$ErrorActionPreference = "Stop"

$InstallDir = if ($env:CRISPY_INSTALL_DIR) { [System.IO.Path]::GetFullPath($env:CRISPY_INSTALL_DIR) } else { Join-Path $HOME ".crispy-factory" }
$CrispyHome = if ($env:CRISPY_HOME) { [System.IO.Path]::GetFullPath($env:CRISPY_HOME) } else { Join-Path $HOME ".crispy-factory" }
$SkipPathEdit = $env:CRISPY_SKIP_PATH_EDIT -eq "1"
$SkipAutostart = $env:CRISPY_SKIP_AUTOSTART -eq "1"

$serverFile = Join-Path $CrispyHome "server.json"
if (Test-Path $serverFile) {
  try {
    $info = Get-Content -Raw $serverFile | ConvertFrom-Json
    Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$($info.url.TrimEnd('/'))/api/shutdown" `
      -Headers @{ Authorization = "Bearer $($info.token)" } -TimeoutSec 5 -ErrorAction Stop | Out-Null
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline -and (Test-Path $serverFile)) { Start-Sleep -Milliseconds 100 }
    Write-Host "Stopped the running daemon."
  } catch {
    Write-Warning "Could not stop running daemon automatically (it may already be stopped or outdated)."
  }
}

if (-not $SkipAutostart) {
  Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'CrispyFactory' -ErrorAction SilentlyContinue
}

foreach ($sub in @("bin", "versions", "current")) {
  $path = Join-Path $InstallDir $sub
  if (Test-Path $path) { Remove-Item -Recurse -Force $path }
}

if (-not $SkipPathEdit) {
  $binDir = (Join-Path $InstallDir "bin").TrimEnd("\")
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($userPath) {
    $parts = $userPath -split ";" | Where-Object { $_ -and $_.TrimEnd("\") -ine $binDir }
    [Environment]::SetEnvironmentVariable("Path", ($parts -join ";"), "User")
  }
}

if ($Purge) {
  if (Test-Path $CrispyHome) { Remove-Item -Recurse -Force $CrispyHome }
  if ((Test-Path $InstallDir) -and ($InstallDir -ine $CrispyHome)) { Remove-Item -Recurse -Force $InstallDir }
  Write-Host "Uninstalled crispy-factory and purged user data at $CrispyHome."
} else {
  Write-Host "Uninstalled crispy-factory from $InstallDir. User data preserved at $CrispyHome."
}
