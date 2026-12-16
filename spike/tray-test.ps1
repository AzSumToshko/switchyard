# Drives the installed app the way a person does: starts it in the tray only, opens the tray
# popup, presses Open, and checks that the main window appears with content and that the app
# keeps responding. Then closes the main window and does it again.
# It moves the mouse and clicks the tray icon, so leave the machine alone while it runs.
# Usage: pwsh spike/tray-test.ps1
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class TrayMouse {
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  public static void Click(int x, int y) { SetCursorPos(x, y); System.Threading.Thread.Sleep(250); mouse_event(2,0,0,0,UIntPtr.Zero); System.Threading.Thread.Sleep(60); mouse_event(4,0,0,0,UIntPtr.Zero); }
}
"@
$A = [System.Windows.Automation.AutomationElement]; $T = [System.Windows.Automation.TreeScope]; $any = [System.Windows.Automation.Condition]::TrueCondition
$root = $A::RootElement
$failed = 0
function Check($name, $pass, $detail = "") { if (-not $pass) { $script:failed++ }; "{0}  {1}{2}" -f $(if ($pass) { "PASS" } else { "FAIL" }), $name, $(if ($detail) { "  ($detail)" } else { "" }) }

function Find-TrayIcon {
  foreach ($w in $root.FindAll($T::Children, $any)) {
    if ($w.Current.ClassName -match 'Chrome|Zed|CASCADIA|Progman') { continue }
    $icon = $w.FindAll($T::Descendants, $any) | Where-Object { $_.Current.Name -like "Switchyard*" -and $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $_.Current.BoundingRectangle.Width -gt 0 -and $_.Current.BoundingRectangle.Width -lt 80 } | Select-Object -First 1
    if ($icon) { return $icon }
  }
}
function Popup-Window { App-Windows | Where-Object { $_.Current.BoundingRectangle.Width -lt 800 } | Select-Object -First 1 }
# The hidden-icons flyout opens and closes on the same button, so one try can miss; try a few times.
function Open-Popup {
  foreach ($try in 1..4) {
    Click-TrayIcon
    if (Popup-Window) { return }
    Start-Sleep -Milliseconds 800
  }
}
function Click-TrayIcon {
  $icon = Find-TrayIcon
  if (-not $icon) {
    # The icon is among the hidden ones: open that flyout first.
    $tray = $root.FindFirst($T::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, "Shell_TrayWnd")))
    $chevron = $tray.FindAll($T::Descendants, $any) | Where-Object { $_.Current.Name -match 'Show Hidden' } | Select-Object -First 1
    if ($chevron) { ($chevron.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)).Invoke(); Start-Sleep -Milliseconds 1500 }
    $icon = Find-TrayIcon
  }
  if (-not $icon) { return }
  $r = $icon.Current.BoundingRectangle
  [TrayMouse]::Click([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
  Start-Sleep -Milliseconds 2500
}
function App-Windows {
  $byPid = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, (Get-Process Switchyard).Id)
  $root.FindAll($T::Children, $byPid) | Where-Object { $_.Current.BoundingRectangle.Width -gt 100 }
}
function Press($window, $name) {
  $button = $window.FindAll($T::Descendants, $any) | Where-Object { $_.Current.Name -eq $name -and $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' } | Select-Object -First 1
  if (-not $button) { throw "No '$name' button." }
  ($button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)).Invoke()
}
# A hung app makes every query against its windows wait forever, so "responding" is always asked first.
function Responding { Start-Sleep -Milliseconds 300; (Get-Process Switchyard).Responding }
function Main-Window { App-Windows | Where-Object { $_.Current.BoundingRectangle.Width -gt 800 } | Select-Object -First 1 }

$exe = Join-Path $env:LOCALAPPDATA "Switchyard\Switchyard.exe"
Get-Process Switchyard -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 2
Start-Process $exe -ArgumentList "--silent"
Start-Sleep 6
Check "starts in the tray without a window" (-not (Main-Window))

foreach ($round in 1, 2) {
  Open-Popup
  $popup = Popup-Window
  Check "round ${round}: the tray popup opens" ([bool]$popup)
  if (-not $popup) { break }
  Press $popup "Open"
  Start-Sleep 6
  $alive = Responding
  Check "round ${round}: the app keeps responding after Open with the main window closed" $alive
  if (-not $alive) { break }
  $main = Main-Window
  $texts = if ($main) { @($main.FindAll($T::Descendants, $any) | Where-Object { $_.Current.Name } | ForEach-Object { $_.Current.Name }) } else { @() }
  Check "round ${round}: the main window shows the app, not a blank page" ($texts -contains "New task" -and $texts -contains "Map") "$($texts.Count) named elements"
  if ($round -eq 1) {
    # Open again while the window exists (the easy path), then close it for the second round.
    Open-Popup
    $popup = Popup-Window
    if ($popup) { Press $popup "Open"; Start-Sleep 2 }
    Check "round 1: Open with the window already there" (Responding)
    ((Main-Window).GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern)).Close()
    Start-Sleep 2
    Check "round 1: the main window closes and the app stays in the tray" ((Responding) -and -not (Main-Window))
  }
}
if ($failed) { "$failed check(s) failed"; exit 1 } else { "all checks passed" }
