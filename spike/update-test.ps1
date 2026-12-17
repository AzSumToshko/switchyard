# Has the installed app update itself: opens Settings, presses "Check for updates", then
# "Install <version>", and waits for the app to come back as the new version.
# Needs a newer release in the public releases repository than the one installed.
# Usage: pwsh spike/update-test.ps1 <expected version>
param([Parameter(Mandatory)][string]$Expected)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]; $T = [System.Windows.Automation.TreeScope]; $any = [System.Windows.Automation.Condition]::TrueCondition
function App-Windows { $A::RootElement.FindAll($T::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, (Get-Process Switchyard).Id))) }
function Main-Window { App-Windows | Where-Object { $_.Current.BoundingRectangle.Width -gt 800 } | Select-Object -First 1 }
function Names($window) { @($window.FindAll($T::Descendants, $any) | ForEach-Object { $_.Current.Name } | Where-Object { $_ }) }
function Press($window, $pattern) {
  $element = $window.FindAll($T::Descendants, $any) | Where-Object { $_.Current.Name -match $pattern -and $_.Current.BoundingRectangle.Width -gt 0 } | Select-Object -First 1
  if (-not $element) { return $false }
  $invoke = $null
  if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) { $invoke.Invoke(); return $true }
  return $false
}
$exe = Join-Path $env:LOCALAPPDATA "Switchyard\Switchyard.exe"
$before = (Get-Item $exe).VersionInfo.ProductVersion
"installed before: $before"
if (-not (Main-Window)) {
  $gauge = App-Windows | Where-Object { $_.Current.Name -eq 'Switchyard usage' } | Select-Object -First 1
  if (-not $gauge) { "the gauge is not on screen"; exit 1 }
  [void](Press $gauge '^Open Switchyard$'); Start-Sleep 6
}
if (-not (Press (Main-Window) '^Settings$')) { "Settings was not found"; exit 1 }
Start-Sleep 5
if (-not (Press (Main-Window) '^Check for updates$')) { "the Check for updates button was not found"; exit 1 }
$status = ""
foreach ($i in 1..20) { Start-Sleep 3; $status = (Names (Main-Window)) | Where-Object { $_ -match 'is available|is the newest|Could not check' } | Select-Object -First 1; if ($status) { break } }
"the app says: $status"
if ($status -notmatch [regex]::Escape($Expected)) { "it did not offer $Expected"; exit 1 }
if (-not (Press (Main-Window) "^Install $([regex]::Escape($Expected))$")) { "the Install button was not found"; exit 1 }
"installing…"
$after = $before
foreach ($i in 1..60) {
  Start-Sleep 5
  $after = (Get-Item $exe -ErrorAction SilentlyContinue).VersionInfo.ProductVersion
  $running = Get-Process Switchyard -ErrorAction SilentlyContinue
  if ($after -eq $Expected -and $running) { break }
}
Start-Sleep 12
$daemon = (Get-Content "$env:USERPROFILE\.switchyard\daemon.json" | ConvertFrom-Json).version
$app = Get-Process Switchyard -ErrorAction SilentlyContinue
"installed after: $after; app running: $([bool]$app); responding: $($app.Responding); daemon: $daemon"
if ($after -eq $Expected -and $app -and $app.Responding -and $daemon -eq $Expected) { "the app updated itself to $Expected" } else { "the update did not complete"; exit 1 }
