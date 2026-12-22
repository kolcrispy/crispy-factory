param(
  [string]$Version = $env:CRISPY_VERSION
)

$ErrorActionPreference = "Stop"

$InstallDir = if ($env:CRISPY_INSTALL_DIR) { [System.IO.Path]::GetFullPath($env:CRISPY_INSTALL_DIR) } else { Join-Path $HOME ".crispy-factory" }
$CrispyHome = if ($env:CRISPY_HOME) { [System.IO.Path]::GetFullPath($env:CRISPY_HOME) } else { Join-Path $HOME ".crispy-factory" }
$BaseUrl = if ($env:CRISPY_RELEASE_BASE_URL) { $env:CRISPY_RELEASE_BASE_URL.TrimEnd("/") } else { "https://github.com/kolcrispy/crispy-factory" }
$SkipPathEdit = $env:CRISPY_SKIP_PATH_EDIT -eq "1"
$SkipAutostart = $env:CRISPY_SKIP_AUTOSTART -eq "1"
$SkipStart = $env:CRISPY_SKIP_START -eq "1"

if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
  Write-Host "Installing Bun..."
  Invoke-RestMethod "https://bun.sh/install.ps1" | Invoke-Expression
  $bunBin = Join-Path $HOME ".bun\bin"
  if ($env:PATH -notlike "*$bunBin*") {
    $env:PATH = "$bunBin;$env:PATH"
  }
  if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
    throw "Bun installation finished, but 'bun' is still not on PATH."
  }
}

function Normalize-Tag([string]$Raw) {
  $t = $Raw.Trim()
  if ($t -notmatch '^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') {
    throw "Invalid version tag: $Raw (expected X.Y.Z or vX.Y.Z)"
  }
  if ($t.StartsWith("v")) { return $t }
  return "v$t"
}

function Resolve-LatestTag([string]$UrlBase) {
  $targetUrl = "$UrlBase/releases/latest"
  $req = [System.Net.HttpWebRequest]::Create($targetUrl)
  $req.Method = "GET"
  $req.AllowAutoRedirect = $false
  $req.Timeout = 15000
  $location = ""
  try {
    $resp = $req.GetResponse()
    try {
      $location = $resp.Headers["Location"]
      if (-not $location) { $location = $resp.ResponseUri.AbsoluteUri }
    } finally {
      $resp.Close()
    }
  } catch [System.Net.WebException] {
    if ($_.Exception.Response) {
      $resp = $_.Exception.Response
      $location = $resp.Headers["Location"]
      $resp.Close()
    } else {
      throw
    }
  }
  if ($location -match '/releases/tag/([^/?#]+)') {
    return Normalize-Tag ([System.Uri]::UnescapeDataString($Matches[1]))
  }
  throw "Could not determine latest release from $targetUrl"
}

function Stop-RunningDaemon([string]$HomeDir) {
  $serverFile = Join-Path $HomeDir "server.json"
  if (-not (Test-Path $serverFile)) { return @{ stopped = $false; manual = $false; port = $null } }
  $port = $null
  try {
    $info = Get-Content -Raw $serverFile | ConvertFrom-Json
    $port = ([System.Uri]$info.url).Port
    $health = Invoke-WebRequest -UseBasicParsing -Uri "$($info.url.TrimEnd('/'))/health" -TimeoutSec 2 -ErrorAction Stop
    if ($health.StatusCode -lt 200 -or $health.StatusCode -ge 300) {
      return @{ stopped = $false; manual = $false; port = $null }
    }
  } catch {
    return @{ stopped = $false; manual = $false; port = $null }
  }

  try {
    Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$($info.url.TrimEnd('/'))/api/shutdown" `
      -Headers @{ Authorization = "Bearer $($info.token)" } -TimeoutSec 5 -ErrorAction Stop | Out-Null
  } catch [System.Net.WebException] {
    if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 404) {
      return @{ stopped = $false; manual = $true; port = $port }
    }
    throw "Failed to stop running daemon. Stop it manually with 'crispy stop' and retry."
  }

  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline) {
    $alive = $false
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$($info.url.TrimEnd('/'))/health" -TimeoutSec 1 -ErrorAction Stop | Out-Null
      $alive = $true
    } catch { }
    if (-not (Test-Path $serverFile) -and -not $alive) {
      return @{ stopped = $true; manual = $false; port = $port }
    }
    Start-Sleep -Milliseconds 100
  }
  throw "Daemon did not stop within 10 seconds. Stop it manually with 'crispy stop' and retry."
}

$Tag = if (-not $Version -or $Version -eq "latest") { Resolve-LatestTag $BaseUrl } else { Normalize-Tag $Version }
$CurrentFile = Join-Path $InstallDir "current"
$ExistingTag = if (Test-Path $CurrentFile) { (Get-Content -Raw $CurrentFile).Trim() } else { $null }
$VersionsDir = Join-Path $InstallDir "versions"
$TargetDir = Join-Path $VersionsDir $Tag
$ArchiveName = "crispy-factory-$Tag.tar.gz"
$DownloadBase = "$BaseUrl/releases/download/$Tag"

New-Item -ItemType Directory -Force -Path $VersionsDir | Out-Null
$StagingName = ".staging-$Tag-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
$StagingDir = Join-Path $VersionsDir $StagingName
$ExtractDir = Join-Path $StagingDir "extract"
$ArchivePath = Join-Path $StagingDir $ArchiveName
$SumsPath = Join-Path $StagingDir "SHA256SUMS.txt"
New-Item -ItemType Directory -Force -Path $ExtractDir | Out-Null

try {
  Write-Host "Downloading crispy-factory $Tag..."
  Invoke-WebRequest -UseBasicParsing -Uri "$DownloadBase/$ArchiveName" -OutFile $ArchivePath -TimeoutSec 60
  Invoke-WebRequest -UseBasicParsing -Uri "$DownloadBase/SHA256SUMS.txt" -OutFile $SumsPath -TimeoutSec 15

  $expected = $null
  foreach ($line in Get-Content $SumsPath) {
    if ($line.Trim() -match '^([0-9a-fA-F]{64})\s+\*?(?:\./)?(.+)$') {
      if ($Matches[2].Trim() -eq $ArchiveName) {
        $expected = $Matches[1].ToLower()
        break
      }
    }
  }
  if (-not $expected) { throw "Checksum entry for $ArchiveName not found in SHA256SUMS.txt" }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($ArchivePath)
  try {
    $actual = [System.BitConverter]::ToString($sha.ComputeHash($stream)).Replace("-", "").ToLower()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
  if ($actual -ne $expected) {
    throw "SHA256 mismatch for ${ArchiveName}: expected $expected, got $actual"
  }

  & tar -xzf $ArchivePath -C $ExtractDir --strip-components=1
  if ($LASTEXITCODE -ne 0) { throw "tar extract failed (exit $LASTEXITCODE)" }

  Push-Location $ExtractDir
  try {
    & bun install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw "bun install failed (exit $LASTEXITCODE)" }
    & bun run postinstall
    if ($LASTEXITCODE -ne 0) { throw "bun run postinstall failed (exit $LASTEXITCODE)" }
  } finally {
    Pop-Location
  }

  $daemon = Stop-RunningDaemon $CrispyHome

  $backupDir = $null
  if (Test-Path $TargetDir) {
    $backupDir = Join-Path $VersionsDir ".old-$Tag-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
    Move-Item -Path $TargetDir -Destination $backupDir
  }
  try {
    Move-Item -Path $ExtractDir -Destination $TargetDir
  } catch {
    if ($backupDir -and (Test-Path $backupDir)) { Move-Item -Path $backupDir -Destination $TargetDir }
    throw
  }
  if ($backupDir -and (Test-Path $backupDir)) {
    Remove-Item -Recurse -Force $backupDir -ErrorAction SilentlyContinue
  }

  $currentTmp = Join-Path $InstallDir "current.tmp.$PID"
  [System.IO.File]::WriteAllText($currentTmp, $Tag)
  Move-Item -Force -Path $currentTmp -Destination $CurrentFile

  $BinDir = Join-Path $InstallDir "bin"
  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

  $cmdShim = @(
    "@echo off"
    "setlocal"
    'set "INSTALL_DIR=%~dp0.."'
    'if not exist "%INSTALL_DIR%\current" ('
    '  echo crispy-factory is not installed: missing %INSTALL_DIR%\current 1>&2'
    "  exit /b 1"
    ")"
    'set /p CRISPY_TAG=<"%INSTALL_DIR%\current"'
    'bun "%INSTALL_DIR%\versions\%CRISPY_TAG%\apps\cli\src\index.ts" %*'
    "exit /b %ERRORLEVEL%"
    ""
  ) -join "`r`n"
  [System.IO.File]::WriteAllText((Join-Path $BinDir "crispy.cmd"), $cmdShim)

  $psShim = @(
    '$installDir = Split-Path -Parent $PSScriptRoot'
    '$currentFile = Join-Path $installDir "current"'
    'if (-not (Test-Path $currentFile)) {'
    '  [Console]::Error.WriteLine("crispy-factory is not installed: missing $currentFile")'
    '  exit 1'
    '}'
    '$tag = (Get-Content -Raw $currentFile).Trim()'
    '& bun (Join-Path $installDir "versions\$tag\apps\cli\src\index.ts") @args'
    'exit $LASTEXITCODE'
    ""
  ) -join "`n"
  [System.IO.File]::WriteAllText((Join-Path $BinDir "crispy.ps1"), $psShim)

  $posixShim = @(
    "#!/usr/bin/env sh"
    "set -eu"
    'SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)'
    'INSTALL_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)'
    'if [ ! -f "$INSTALL_DIR/current" ]; then'
    '  echo "crispy-factory is not installed: missing $INSTALL_DIR/current" >&2'
    "  exit 1"
    "fi"
    'TAG=$(tr -d ''\r\n'' < "$INSTALL_DIR/current")'
    'exec bun "$INSTALL_DIR/versions/$TAG/apps/cli/src/index.ts" "$@"'
    ""
  ) -join "`n"
  [System.IO.File]::WriteAllText((Join-Path $BinDir "crispy"), $posixShim)

  foreach ($entry in Get-ChildItem -Directory $VersionsDir) {
    if ($entry.Name -eq $Tag -or $entry.Name -eq $ExistingTag -or $entry.Name -eq $StagingName) { continue }
    Remove-Item -Recurse -Force $entry.FullName -ErrorAction SilentlyContinue
  }

  if (-not $SkipPathEdit) {
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $normalizedBin = $BinDir.TrimEnd("\")
    $entries = @()
    if ($userPath) { $entries = $userPath -split ";" | Where-Object { $_ } }
    if (-not ($entries | Where-Object { $_.TrimEnd("\") -ieq $normalizedBin })) {
      $newUserPath = (@($entries) + $BinDir) -join ";"
      [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
    }
    if (-not (($env:PATH -split ";") | Where-Object { $_.TrimEnd("\") -ieq $normalizedBin })) {
      $env:PATH = "$BinDir;$env:PATH"
    }
  }

  $cliEntry = Join-Path $TargetDir "apps\cli\src\index.ts"
  if (-not $SkipAutostart) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & bun $cliEntry autostart enable
      if ($LASTEXITCODE -ne 0) {
        Write-Warning "Could not enable login auto-start automatically. Run 'crispy autostart enable' later."
      }
    } catch {
      Write-Warning "Could not enable login auto-start automatically: $($_.Exception.Message)"
    } finally {
      $ErrorActionPreference = $prevEap
    }
  }

  Write-Host "Installed crispy-factory $Tag to $InstallDir"
  if ($daemon.stopped -and -not $SkipStart) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      $startArgs = @($cliEntry, "start")
      if ($daemon.port) { $startArgs += @("--port", "$($daemon.port)") }
      & bun @startArgs
      if ($LASTEXITCODE -eq 0) {
        Write-Host "Restarted the daemon on $Tag."
      } else {
        Write-Warning "Stopped the previous daemon, but could not restart on $Tag. Run 'crispy start' manually."
      }
    } catch {
      Write-Warning "Stopped the previous daemon, but could not restart on ${Tag}: $($_.Exception.Message)"
    } finally {
      $ErrorActionPreference = $prevEap
    }
  } elseif ($daemon.stopped) {
    Write-Host "Stopped the running daemon. Start it again with 'crispy start'."
  } elseif ($daemon.manual) {
    Write-Warning "Running daemon does not support auto-stop. Restart it manually with 'crispy start'."
  } elseif (-not $ExistingTag -and -not $SkipStart) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & bun $cliEntry start
      if ($LASTEXITCODE -ne 0) {
        Write-Warning "Could not start daemon automatically. Run 'crispy start' manually."
      }
    } catch {
      Write-Warning "Could not start daemon automatically: $($_.Exception.Message)"
    } finally {
      $ErrorActionPreference = $prevEap
    }
  }
  Write-Host "Next: run 'crispy doctor' to verify git, gh, and agent providers (agy / omp)."
} finally {
  if (Test-Path $StagingDir) {
    Remove-Item -Recurse -Force $StagingDir -ErrorAction SilentlyContinue
  }
}
