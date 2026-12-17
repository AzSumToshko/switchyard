# Builds the Android app and puts it where the phone can download it:
#   http://<this computer's Tailscale address>:<phone page port>/app.apk
# The app is told this computer's address, so it finds it on first start.
# Needs the Android SDK, a JDK and Gradle 8.13 or newer. The app is signed with this machine's
# Android debug key, which is enough to install it on your own phone and to update it later.
# Usage: pwsh tools/build-mobile.ps1 [-Server http://host:port]
param([string]$Server)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$sdk = @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, "$env:LOCALAPPDATA\Android\Sdk") | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $sdk) { throw "The Android SDK was not found. Install it, or set ANDROID_HOME." }
$env:ANDROID_HOME = $sdk

if (-not $Server) {
  # This computer's address on the tailnet (100.64.0.0/10) and the port of the phone page.
  $address = Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -match '^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.' } | Select-Object -First 1 -ExpandProperty IPAddress
  if (-not $address) { throw "Tailscale is not connected on this computer, so there is no address to give the app. Pass -Server." }
  $port = 47617
  $config = Join-Path $env:USERPROFILE ".switchyard\config.toml"
  if ((Test-Path $config) -and ((Get-Content $config -Raw) -match '(?ms)^\[remote\].*?^port\s*=\s*(\d+)')) { $port = $Matches[1] }
  $Server = "http://${address}:$port"
}
$version = (Get-Content (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
$parts = $version.Split(".") | ForEach-Object { [int]$_ }
$code = $parts[0] * 10000 + $parts[1] * 100 + $parts[2]

Push-Location (Join-Path $root "mobile")
try {
  gradle --console=plain -q assembleDebug "-PswitchyardServer=$Server" "-PswitchyardVersion=$version" "-PswitchyardVersionCode=$code"
  if ($LASTEXITCODE -ne 0) { throw "Building the Android app failed." }
} finally { Pop-Location }

$built = Join-Path $root "mobile\app\build\outputs\apk\debug\app-debug.apk"
$target = Join-Path $env:USERPROFILE ".switchyard\mobile"
New-Item -ItemType Directory -Force $target | Out-Null
Copy-Item $built (Join-Path $target "Switchyard.apk") -Force
"Built Switchyard $version for Android ($([int]((Get-Item $built).Length / 1KB)) KB), looking for this computer at $Server"
"On the phone, with Tailscale on, open: $Server/app.apk"
