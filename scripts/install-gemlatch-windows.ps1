<#
.SYNOPSIS
  Downloads and verifies the pinned official GemLatch Windows x86_64 release into an isolated runtime directory.
.DESCRIPTION
  Does NOT copy GPL-3.0 source code into Chat On Steroids and does NOT touch existing user configs or business repos.
  Verifies SHA-256 against official SHA256SUMS.txt before extracting gemlatch.exe.
#>
param(
  [string]$Version = 'v0.5.2',
  [string]$RuntimeDir = 'd:\code\others\gemlatch-runtime'
)

$ErrorActionPreference = 'Stop'

$dlDir = Join-Path $RuntimeDir 'downloads'
$binDir = Join-Path $RuntimeDir 'bin'
$cfgDir = Join-Path $RuntimeDir 'config'
$rtDir = Join-Path $RuntimeDir 'runtime'
$logDir = Join-Path $RuntimeDir 'logs'

foreach ($d in @($RuntimeDir, $dlDir, $binDir, $cfgDir, $rtDir, $logDir)) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}

$assetName = "gemlatch-$Version-windows-x86_64.zip"
$zipPath = Join-Path $dlDir $assetName
$sumsPath = Join-Path $dlDir 'SHA256SUMS.txt'

Write-Host "[1/4] Downloading GemLatch $Version from DicSeek/gemlatch..."
if (Get-Command gh -ErrorAction SilentlyContinue) {
  gh release download $Version --repo DicSeek/gemlatch --pattern $assetName --pattern 'SHA256SUMS.txt' --dir $dlDir --clobber
} else {
  $baseUrl = "https://github.com/DicSeek/gemlatch/releases/download/$Version"
  Invoke-WebRequest -Uri "$baseUrl/$assetName" -OutFile $zipPath
  Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $sumsPath
}

Write-Host "[2/4] Verifying SHA-256 checksum..."
$line = Get-Content $sumsPath | Where-Object { $_ -match [regex]::Escape($assetName) } | Select-Object -First 1
if (-not $line) { throw "Checksum entry for $assetName not found in SHA256SUMS.txt" }
$expected = ($line -split '\s+')[0].ToLowerInvariant()
$actual = (Get-FileHash -Algorithm SHA256 $zipPath).Hash.ToLowerInvariant()
if ($expected -ne $actual) {
  throw "SHA-256 mismatch! Expected=$expected Actual=$actual"
}
Write-Host "SHA-256 verified: $actual"

Write-Host "[3/4] Extracting gemlatch.exe..."
$extractDir = Join-Path $dlDir 'extracted'
if (Test-Path $extractDir) { Remove-Item -Recurse -Force $extractDir }
Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
$exe = Get-ChildItem -Path $extractDir -Recurse -Filter 'gemlatch.exe' | Select-Object -First 1
if (-not $exe) { throw 'gemlatch.exe not found inside release archive' }
$targetExe = Join-Path $binDir 'gemlatch.exe'
Copy-Item -Path $exe.FullName -Destination $targetExe -Force

Write-Host "[4/4] Writing safe default allowlist.toml outside workspaces..."
$allowlistPath = Join-Path $cfgDir 'allowlist.toml'
if (-not (Test-Path $allowlistPath)) {
  @'
max_timeout_ms = 18000
max_response_bytes = 98304
allow_shell_exec = false
enable_delegate = true
allow_unrestricted_fs = false
allow_read_image = false

[presets.git_readonly]
read_only = true
program = "git"
default_args = ["status", "--short"]
allowed_subcommands = ["status", "diff", "log", "branch"]

[presets.node_test]
read_only = false
program = "node"
fixed_args = ["--test"]
allow_extra_args = true
allowed_arg_pattern = "^[a-zA-Z0-9_./\\\\-]+$"
'@ | Set-Content -Path $allowlistPath -Encoding UTF8
}

& $targetExe --version
Write-Host "Installed GemLatch $Version to: $targetExe"
Write-Host "Config: $allowlistPath"
Write-Host "Logs:   $logDir"
