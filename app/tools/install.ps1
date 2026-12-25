# Builds the installer and installs Switchyard for the current user.
#   1. builds the Android app, when the Android SDK is here, so the installer can carry it
#      builds the interface (ui/), and compiles the daemon into one executable (no bun or
#      source folder needed to run it)
#   2. builds the desktop app and its installer, which carries the daemon along
#   3. runs the installer without questions, and sets the app to start with Windows, in the tray
# The installer itself ends up in app\target\release\bundle\nsis and works on any Windows 10/11 PC.
# Usage: pwsh app/tools/install.ps1 [-NoBuild] [-NoAutostart]
param([switch]$NoBuild, [switch]$NoAutostart)
$ErrorActionPreference = "Stop"
$app = Split-Path $PSScriptRoot -Parent
$root = Split-Path $app -Parent

if (-not $NoBuild) {
  # A release always carries the Android app. A local build does when it can be built here.
  if (@($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, "$env:LOCALAPPDATA\Android\Sdk") | Where-Object { $_ -and (Test-Path $_) }) {
    pwsh (Join-Path $root "tools\build-mobile.ps1")
    if ($LASTEXITCODE -ne 0) { throw "Building the Android app failed." }
  }
  Push-Location $root
  try {
    bun tools/build-daemon.ts
    if ($LASTEXITCODE -ne 0) { throw "Building the daemon failed." }
  } finally { Pop-Location }
  # Updates are only accepted when signed with this key; the installer build needs it to sign.
  $key = Join-Path $env:USERPROFILE ".tauri\switchyard.key"
  if (-not $env:TAURI_SIGNING_PRIVATE_KEY) {
    if (-not (Test-Path $key)) { throw "The update signing key was not found at $key. Create one with: cargo tauri signer generate -w `"$key`"" }
    # tauri-cli reads the file itself when given its path, so the key does not sit in the environment.
    $env:TAURI_SIGNING_PRIVATE_KEY = $key
  }
  # The key's password: from the environment, else from the Windows Credential Manager, where
  # tools/protect-update-key.ts keeps it. A key without one (the empty password) makes tauri-cli
  # ask for it; pressing Enter answers.
  if (-not $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
    . (Join-Path $PSScriptRoot "update-key-password.ps1")
    $saved = Get-UpdateKeyPassword
    if ($saved) { $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $saved }
  }
  Push-Location $app
  try {
    # The UI is embedded at build time; touching build.rs makes cargo pick up changed UI files and icons.
    (Get-Item build.rs).LastWriteTime = Get-Date
    cargo tauri build
    if ($LASTEXITCODE -ne 0) { throw "Building the app failed." }
  } finally { Pop-Location }
}

$setup = Get-ChildItem (Join-Path $app "target\release\bundle\nsis\*-setup.exe") | Sort-Object LastWriteTime | Select-Object -Last 1
if (-not $setup) { throw "No installer was found. Run without -NoBuild first." }

# The app must not be running while its files are replaced. The installer stops the daemon itself.
Get-Process Switchyard -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Process $setup.FullName -ArgumentList "/S" -Wait

$exe = Join-Path $env:LOCALAPPDATA "Switchyard\Switchyard.exe"
if (-not (Test-Path $exe)) { throw "The installer ran, but $exe is missing." }

# Earlier versions were copied to Programs\Switchyard by this script, with a hand-made shortcut.
$old = Join-Path $env:LOCALAPPDATA "Programs\Switchyard"
if (Test-Path (Join-Path $old "Switchyard.exe")) { Remove-Item $old -Recurse -Force }

$run = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
if ($NoAutostart) { Remove-ItemProperty $run -Name Switchyard -ErrorAction SilentlyContinue }
else { Set-ItemProperty $run -Name Switchyard -Value "`"$exe`" --silent" }

Start-Process $exe -ArgumentList "--silent"
"Installed $($setup.Name) to $(Split-Path $exe) and started it in the tray."
