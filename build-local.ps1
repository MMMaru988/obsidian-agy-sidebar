$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$VendorPath = Join-Path $Root "vendor\xterm-bundle.js"
$PluginSrcPath = Join-Path $Root "src\plugin.js"
$OutMainPath = Join-Path $Root "main.js"
$VaultPluginDir = "C:\Users\naaga\OneDrive\onedrive sync\.obsidian\plugins\agy-sidebar"

if (-not (Test-Path $VendorPath)) { throw "Missing $VendorPath" }
if (-not (Test-Path $PluginSrcPath)) { throw "Missing $PluginSrcPath" }

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$vendorContent = [System.IO.File]::ReadAllText($VendorPath, $utf8NoBom)
$pluginContent = [System.IO.File]::ReadAllText($PluginSrcPath, $utf8NoBom)
$combined = $vendorContent.TrimEnd() + "`n`n" + $pluginContent.TrimStart() + "`n/* nosourcemap */`n"
[System.IO.File]::WriteAllText($OutMainPath, $combined, $utf8NoBom)

New-Item -ItemType Directory -Force $VaultPluginDir | Out-Null
Copy-Item -Force $OutMainPath (Join-Path $VaultPluginDir "main.js")
Copy-Item -Force (Join-Path $Root "manifest.json") (Join-Path $VaultPluginDir "manifest.json")
Copy-Item -Force (Join-Path $Root "styles.css") (Join-Path $VaultPluginDir "styles.css")

Write-Host "Built $OutMainPath ($((Get-Item $OutMainPath).Length) bytes) and deployed to $VaultPluginDir"
