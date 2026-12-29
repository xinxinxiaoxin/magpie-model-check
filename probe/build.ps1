# Build a private copy of Magpie's test code. The input is the unmodified
# github.com/yetone/magpie v0.1.7938 source tree (including third_party).
param([Parameter(Mandatory)][string]$Source, [string]$Go = 'go')
$ErrorActionPreference = 'Stop'
$sourceDir = (Resolve-Path -LiteralPath $Source).Path
$goExe = (Get-Command $Go -CommandType Application).Source
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'bin'
$overlay = Join-Path $root '.sandbox/overlay.json'
New-Item -ItemType Directory -Force -Path $bin, (Split-Path $overlay) | Out-Null
$files = @{}
$files[(Join-Path $sourceDir 'internal/provider/model_check_bridge.go')] = Join-Path $PSScriptRoot 'bridge.go'
$files[(Join-Path $sourceDir 'cmd/model-check/main.go')] = Join-Path $PSScriptRoot 'main.go'
$mapping = @{ Replace = $files } | ConvertTo-Json
[IO.File]::WriteAllText($overlay, $mapping, [Text.UTF8Encoding]::new($false))
Push-Location -LiteralPath $sourceDir
try {
    & $goExe build -p 5 -trimpath -buildvcs=false -overlay $overlay -ldflags '-s -w' -o (Join-Path $bin 'model-check.exe') ./cmd/model-check
    if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
    Copy-Item -LiteralPath 'LICENSE' -Destination (Join-Path $bin 'MAGPIE-LICENSE.txt')
} finally {
    Pop-Location
}
