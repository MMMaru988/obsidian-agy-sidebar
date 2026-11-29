param(
  [string]$VaultPluginDir = $env:OBSIDIAN_PLUGIN_DIR
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$OutMainPath = Join-Path $Root "main.js"
if (-not $VaultPluginDir) {
  $VaultPluginDir = "C:\Users\naaga\OneDrive\onedrive sync\.obsidian\plugins\agy-sidebar"
}

Push-Location $Root
try {
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}

New-Item -ItemType Directory -Force $VaultPluginDir | Out-Null
Copy-Item -Force $OutMainPath (Join-Path $VaultPluginDir "main.js")
Copy-Item -Force (Join-Path $Root "manifest.json") (Join-Path $VaultPluginDir "manifest.json")
Copy-Item -Force (Join-Path $Root "styles.css") (Join-Path $VaultPluginDir "styles.css")

Write-Host "Built $OutMainPath ($((Get-Item $OutMainPath).Length) bytes) and deployed to $VaultPluginDir"
