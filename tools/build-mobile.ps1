# Builds the Android app and puts it where it is needed:
#   app\binaries\Switchyard.apk            carried along by the desktop installer
#   ~\.switchyard\mobile\Switchyard.apk    served to the phone when Switchyard runs from source
# The phone downloads it from the computer (http://<address>:<port>/app.apk). The app has its own
# version, in mobile\version.json, which goes up only when the app itself changes.
#
# Android only accepts a newer app over an installed one when both are signed with the same key.
# The key is taken from SWITCHYARD_KEYSTORE / SWITCHYARD_KEYSTORE_PASSWORD, or from
# ~\.tauri\switchyard-android.jks with its password in the Windows Credential Manager
# (switchyard-android-keystore; an old ~\.tauri\switchyard-android.pass file is read if it is still
# there, never written). Without a
# key the build fails, unless -DebugKey asks for this machine's debug key: fine to try things, but
# such an app cannot replace one signed with the real key. Changing the key: mobile/app/build.gradle.
#
# Needs the Android SDK, a JDK and Gradle 8.13 or newer.
# Usage: pwsh tools/build-mobile.ps1 [-Server http://host:port] [-DebugKey]
#   -Server makes the app look for that computer on first start; without it the app asks.
param([string]$Server = "", [switch]$DebugKey)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$sdk = @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, "$env:LOCALAPPDATA\Android\Sdk") | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $sdk) { throw "The Android SDK was not found. Install it, or set ANDROID_HOME." }
$env:ANDROID_HOME = $sdk

if (-not $env:SWITCHYARD_KEYSTORE) {
  $store = Join-Path $env:USERPROFILE ".tauri\switchyard-android.jks"
  $pass = Join-Path $env:USERPROFILE ".tauri\switchyard-android.pass"
  # The password lives in the Credential Manager, like the update key's, not in a file beside the key.
  # A process of its own: the helper writes the password to its own output, which is captured here
  # and never reaches this console.
  $saved = & pwsh -NoProfile -File (Join-Path $root "app\tools\update-key-password.ps1") -Read -Target "switchyard-android-keystore" 2>$null
  if ((Test-Path $store) -and ($LASTEXITCODE -eq 0) -and $saved) {
    $env:SWITCHYARD_KEYSTORE = $store
    $env:SWITCHYARD_KEYSTORE_PASSWORD = "$saved".Trim()
  } elseif ((Test-Path $store) -and (Test-Path $pass)) {
    $env:SWITCHYARD_KEYSTORE = $store
    $env:SWITCHYARD_KEYSTORE_PASSWORD = (Get-Content $pass -Raw).Trim()
  }
}
$signed = [bool]$env:SWITCHYARD_KEYSTORE

$version = (Get-Content (Join-Path $root "mobile\version.json") -Raw | ConvertFrom-Json).version

Push-Location (Join-Path $root "mobile")
try {
  # The "direct" flavor: the app the computer hands out. The "play" flavor is for Google Play (mobile/app/build.gradle).
  gradle --console=plain -q assembleDirectRelease "-PswitchyardServer=$Server" "-PswitchyardDebugKey=$(if ($DebugKey -and -not $signed) { 'true' } else { 'false' })"
  if ($LASTEXITCODE -ne 0) { throw "Building the Android app failed." }
} finally { Pop-Location }

$built = Join-Path $root "mobile\app\build\outputs\apk\direct\release\app-direct-release.apk"
if (-not (Test-Path $built)) { throw "The build finished without $built." }
foreach ($target in @((Join-Path $root "app\binaries"), (Join-Path $env:USERPROFILE ".switchyard\mobile"))) {
  New-Item -ItemType Directory -Force $target | Out-Null
  Copy-Item $built (Join-Path $target "Switchyard.apk") -Force
}
"Built the Android app, version $version ($([int]((Get-Item $built).Length / 1KB)) KB), signed with $(if ($signed) { 'the release key' } else { 'the debug key of this machine' })$(if ($Server) { ", looking for the computer at $Server" })"
