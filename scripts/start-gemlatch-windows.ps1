<#
.SYNOPSIS
  Starts the standalone GemLatch service on loopback only (127.0.0.1) with isolated config and logs.
.DESCRIPTION
  Never binds to non-loopback interfaces, never enables shell_exec or unrestricted_fs by default,
  and never prints secret.key contents to stdout or logs.
#>
param(
  [string]$RuntimeDir = 'd:\code\others\gemlatch-runtime',
  [string]$Workspace = 'd:\code\others\gemlatch-runtime\test-workspace',
  [int]$Port = 3006,
  [int]$CdpPort = 9222,
  [switch]$ReadOnlyAllowlist,
  [switch]$LaunchDebugChrome
)

$ErrorActionPreference = 'Stop'

$exe = Join-Path $RuntimeDir 'bin\gemlatch.exe'
if (-not (Test-Path $exe)) {
  throw "gemlatch.exe not found at $exe. Run scripts\install-gemlatch-windows.ps1 first."
}
if (-not (Test-Path $Workspace)) {
  throw "Workspace directory not found: $Workspace"
}

$allowlist = if ($ReadOnlyAllowlist) {
  Join-Path $RuntimeDir 'config\allowlist.readonly.toml'
} else {
  Join-Path $RuntimeDir 'config\allowlist.toml'
}
$keyFile = Join-Path $RuntimeDir 'runtime\secret.key'
$logDir = Join-Path $RuntimeDir 'logs'
New-Item -ItemType Directory -Force -Path $logDir, (Split-Path $keyFile) | Out-Null

$stdoutLog = Join-Path $logDir 'gemlatch-stdout.log'
$stderrLog = Join-Path $logDir 'gemlatch-stderr.log'

if ($LaunchDebugChrome) {
  $chrome = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $chrome) {
    Write-Warning 'Chrome executable not found in standard paths; launch debug Chrome manually.'
  } else {
    $profileDir = Join-Path $env:LOCALAPPDATA 'gemlatch-chrome-profile'
    Write-Host "Launching isolated Chrome CDP on 127.0.0.1:$CdpPort (profile: $profileDir)..."
    Start-Process -FilePath $chrome -ArgumentList @(
      "--remote-debugging-port=$CdpPort",
      "--user-data-dir=$profileDir",
      'https://gemini.google.com/app'
    ) | Out-Null
  }
}

Write-Host "Starting GemLatch on http://127.0.0.1:$Port (workspace=$Workspace)..."
$proc = Start-Process -FilePath $exe -ArgumentList @(
  '--root', $Workspace,
  '--host', '127.0.0.1',
  '--port', "$Port",
  '--allowlist', $allowlist,
  '--key-file', $keyFile,
  '--enable-delegate'
) -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -PassThru -WindowStyle Hidden

$healthy = $false
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Milliseconds 200
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2
    if ($health.status -eq 'ok') {
      $healthy = $true
      break
    }
  } catch {}
}

if (-not $healthy) {
  throw "GemLatch failed to become healthy on 127.0.0.1:$Port. Inspect $stderrLog"
}

Write-Host "GemLatch started (PID=$($proc.Id), version=$($health.version), tools=$($health.tools), fs_mode=$($health.fs_mode))."
Write-Host "Secret key file (do not share): $keyFile"
Write-Host "Next manual step: expose http://127.0.0.1:$Port via ngrok/cloudflared HTTPS tunnel and register https://<domain>/mcp/<key> in Gemini Web Developer Mode."
