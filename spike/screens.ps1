# Saves a picture of every page of the installed app's main window, for design reviews.
# It brings the window to the front and clicks through the sidebar, so leave the machine alone meanwhile.
# Usage: pwsh spike/screens.ps1 <output folder>
param([Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class Win { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); }
"@
$A = [System.Windows.Automation.AutomationElement]; $T = [System.Windows.Automation.TreeScope]; $any = [System.Windows.Automation.Condition]::TrueCondition
function App-Windows { $A::RootElement.FindAll($T::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, (Get-Process Switchyard).Id))) }
function Main-Window { App-Windows | Where-Object { $_.Current.BoundingRectangle.Width -gt 800 } | Select-Object -First 1 }
function Press($window, $name) {
  $element = $window.FindAll($T::Descendants, $any) | Where-Object { $_.Current.Name -eq $name -and $_.Current.BoundingRectangle.Width -gt 0 } | Select-Object -First 1
  if (-not $element) { return $false }
  $invoke = $null
  if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) { $invoke.Invoke(); return $true }
  return $false
}
function Snap($name) {
  $window = Main-Window
  [void][Win]::SetForegroundWindow([IntPtr]$window.Current.NativeWindowHandle); Start-Sleep -Milliseconds 700
  $r = $window.Current.BoundingRectangle
  $bitmap = New-Object System.Drawing.Bitmap ([int]$r.Width), ([int]$r.Height)
  [System.Drawing.Graphics]::FromImage($bitmap).CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $bitmap.Size)
  $bitmap.Save((Join-Path $Out "$name.png"))
}
New-Item -ItemType Directory -Force $Out | Out-Null
if (-not (Main-Window)) {
  $gauge = App-Windows | Where-Object { $_.Current.Name -eq 'Switchyard usage' } | Select-Object -First 1
  [void](Press $gauge "Open Switchyard"); Start-Sleep 6
}
foreach ($page in "Tasks", "Map", "Today", "History", "Schedules", "Usage", "Cleanup", "Settings") {
  if (Press (Main-Window) $page) { Start-Sleep 6; Snap "desktop-$($page.ToLower())" }
}
[void](Press (Main-Window) "Tasks"); Start-Sleep 3
if (Press (Main-Window) "New task") { Start-Sleep 3; Snap "desktop-new-task" }
"saved to $Out"
