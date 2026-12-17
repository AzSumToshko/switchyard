# Checks the usage gauge in the installed app: it is on screen, fully inside the work area, its
# button opens Switchyard without freezing the app, it can be dragged, and it comes back where
# it was left after a restart. It drags with the real mouse, so leave the machine alone meanwhile.
# Usage: pwsh spike/gauge-test.ps1
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class GaugeMouse {
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  public static void Drag(int x1, int y1, int x2, int y2) {
    SetCursorPos(x1, y1); System.Threading.Thread.Sleep(200); mouse_event(2,0,0,0,UIntPtr.Zero); System.Threading.Thread.Sleep(150);
    for (int i = 1; i <= 12; i++) { SetCursorPos(x1 + (x2 - x1) * i / 12, y1 + (y2 - y1) * i / 12); System.Threading.Thread.Sleep(30); }
    System.Threading.Thread.Sleep(150); mouse_event(4,0,0,0,UIntPtr.Zero);
  }
}
"@
$A = [System.Windows.Automation.AutomationElement]; $T = [System.Windows.Automation.TreeScope]; $any = [System.Windows.Automation.Condition]::TrueCondition
$failed = 0
function Check($name, $pass, $detail = "") { if (-not $pass) { $script:failed++ }; "{0}  {1}{2}" -f $(if ($pass) { "PASS" } else { "FAIL" }), $name, $(if ($detail) { "  ($detail)" } else { "" }) }
function App-Windows { $A::RootElement.FindAll($T::Children, (New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, (Get-Process Switchyard).Id))) }
function Gauge { App-Windows | Where-Object { $_.Current.Name -eq 'Switchyard usage' } | Select-Object -First 1 }
function Main-Window { App-Windows | Where-Object { $_.Current.BoundingRectangle.Width -gt 800 } | Select-Object -First 1 }
function Box($element) { $r = $element.Current.BoundingRectangle; [pscustomobject]@{ X = [int]$r.X; Y = [int]$r.Y; W = [int]$r.Width; H = [int]$r.Height } }
function Restart-App { Get-Process Switchyard -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 2; Start-Process (Join-Path $env:LOCALAPPDATA "Switchyard\Switchyard.exe") -ArgumentList "--silent"; Start-Sleep 8 }

Restart-App
$gauge = Gauge
Check "the gauge is on screen after the app starts" ([bool]$gauge)
if (-not $gauge) { exit 1 }
$box = Box $gauge
$screen = [System.Windows.Forms.Screen]::FromPoint((New-Object System.Drawing.Point $box.X, $box.Y)).WorkingArea
Check "it is small and fully inside the screen" ($box.H -le 60 -and $box.X -ge $screen.X -and $box.Y -ge $screen.Y -and ($box.X + $box.W) -le $screen.Right -and ($box.Y + $box.H) -le $screen.Bottom) "$($box.W)x$($box.H) at $($box.X),$($box.Y)"
$names = @($gauge.FindAll($T::Descendants, $any) | ForEach-Object { $_.Current.Name } | Where-Object { $_ })
Check "it shows usage numbers" (@($names | Where-Object { $_ -match '^\d+%$' }).Count -ge 2) (($names | Select-Object -First 8) -join ' ')

$open = $gauge.FindAll($T::Descendants, $any) | Where-Object { $_.Current.Name -eq 'Open Switchyard' } | Select-Object -First 1
($open.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)).Invoke()
Start-Sleep 6
$alive = (Get-Process Switchyard).Responding
Check "its button opens Switchyard and the app keeps responding" ($alive -and [bool](Main-Window))
if (-not $alive) { exit 1 }
((Main-Window).GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern)).Close()
Start-Sleep 2

# Drag it by its left end (the agent mark), up and to the left.
$from = @(($box.X + 14), ($box.Y + [int]($box.H / 2)))
[GaugeMouse]::Drag($from[0], $from[1], $from[0] - 300, $from[1] - 200)
Start-Sleep 3
$moved = Box (Gauge)
Check "it can be dragged" ([Math]::Abs(($box.X - $moved.X) - 300) -lt 40 -and [Math]::Abs(($box.Y - $moved.Y) - 200) -lt 40) "now at $($moved.X),$($moved.Y)"
Check "the app still responds after the drag" (Get-Process Switchyard).Responding

Restart-App
$again = Box (Gauge)
Check "it comes back where it was left after a restart" ([Math]::Abs($again.X - $moved.X) -lt 6 -and [Math]::Abs($again.Y - $moved.Y) -lt 6) "at $($again.X),$($again.Y)"

# Put it back where it started, so the test leaves things as it found them.
[GaugeMouse]::Drag($again.X + 14, $again.Y + [int]($again.H / 2), $box.X + 14, $box.Y + [int]($box.H / 2))
Start-Sleep 3
if ($failed) { "$failed check(s) failed"; exit 1 } else { "all checks passed" }
