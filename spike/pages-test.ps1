# Walks through the main window of the installed app: opens it from the gauge, visits every
# page, and checks that each one shows its content and that the app keeps responding.
# Usage: pwsh spike/pages-test.ps1
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class PageMouse {
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  public static void Click(int x, int y) { SetCursorPos(x, y); System.Threading.Thread.Sleep(200); mouse_event(2,0,0,0,UIntPtr.Zero); System.Threading.Thread.Sleep(60); mouse_event(4,0,0,0,UIntPtr.Zero); }
}
"@
$A = [System.Windows.Automation.AutomationElement]; $T = [System.Windows.Automation.TreeScope]; $any = [System.Windows.Automation.Condition]::TrueCondition
$failed = 0
function Check($name, $pass, $detail = "") { if (-not $pass) { $script:failed++ }; "{0}  {1}{2}" -f $(if ($pass) { "PASS" } else { "FAIL" }), $name, $(if ($detail) { "  ($detail)" } else { "" }) }
function App-Windows { $A::RootElement.FindAll($T::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, (Get-Process Switchyard).Id))) }
function Main-Window { App-Windows | Where-Object { $_.Current.BoundingRectangle.Width -gt 800 } | Select-Object -First 1 }
function Names($window) { @($window.FindAll($T::Descendants, $any) | ForEach-Object { $_.Current.Name } | Where-Object { $_ }) }
function Press($window, $name) {
  $element = $window.FindAll($T::Descendants, $any) | Where-Object { $_.Current.Name -eq $name -and $_.Current.BoundingRectangle.Width -gt 0 } | Select-Object -First 1
  if (-not $element) { return $false }
  $pattern = $null
  if ($element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
  else { $r = $element.Current.BoundingRectangle; [PageMouse]::Click([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2)) }
  return $true
}

if (-not (Main-Window)) {
  $gauge = App-Windows | Where-Object { $_.Current.Name -eq 'Switchyard usage' } | Select-Object -First 1
  if (-not $gauge) { "the gauge is not on screen, so the main window cannot be opened from it"; exit 1 }
  [void](Press $gauge "Open Switchyard")
  Start-Sleep 6
}
Check "the main window is open and the app responds" ((Get-Process Switchyard).Responding -and [bool](Main-Window))
if (-not (Get-Process Switchyard).Responding) { exit 1 }

$pages = [ordered]@{
  "Map"      = @("Show finished")
  "Today"    = @("Copy as text")
  "Cleanup"  = @("Look again", "Servers still running", "Working copies and branches")
  "History"  = @("Include delegated")
  "Usage"    = @("How the agents are doing")
  "Settings" = @("Usage gauge", "Tell me about agents started elsewhere", "Refresh usage every (seconds)")
  "Tasks"    = @("New task", "Plan")
}
foreach ($page in $pages.Keys) {
  $main = Main-Window
  if (-not (Press $main $page)) { Check "open $page" $false "no such item in the sidebar"; continue }
  Start-Sleep 5
  if (-not (Get-Process Switchyard).Responding) { Check "$page keeps the app responding" $false; exit 1 }
  $names = Names (Main-Window)
  $missing = @($pages[$page] | Where-Object { $names -notcontains $_ })
  Check "$page shows its content" ($missing.Count -eq 0) $(if ($missing.Count) { "missing: $($missing -join ', ')" } else { "$($names.Count) named elements" })
}
((Main-Window).GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern)).Close()
if ($failed) { "$failed check(s) failed"; exit 1 } else { "all checks passed" }
