# Checks that the usage gauge slides behind the main window while that window is in use and
# covered by it, comes back on top when the window is left, and that focus never moves by itself.
#   pwsh spike\gauge-overlap-test.ps1
Add-Type @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class W {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  public struct RECT { public int L, T, R, B; }
  public static List<IntPtr> Of(uint pid) {
    var found = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) found.Add(h); return true; }, IntPtr.Zero);
    return found;
  }
  public static string Title(IntPtr h) { var s = new StringBuilder(200); GetWindowText(h, s, 200); return s.ToString(); }
  // True when `below` comes after `above` in the stacking order.
  public static bool Under(IntPtr above, IntPtr below) {
    for (var h = GetWindow(above, 2); h != IntPtr.Zero; h = GetWindow(h, 2)) if (h == below) return true;
    return false;
  }
  public static bool Topmost(IntPtr h) { return (GetWindowLong(h, -20) & 8) != 0; }
  public static void Front(IntPtr h) { keybd_event(0x12, 0, 0, UIntPtr.Zero); SetForegroundWindow(h); keybd_event(0x12, 0, 2, UIntPtr.Zero); }
}
'@
$exe = "$env:LOCALAPPDATA\Switchyard\switchyard.exe"
if (-not (Test-Path $exe)) { $exe = (Get-ChildItem "$env:LOCALAPPDATA\Switchyard\*.exe" | Where-Object Name -notmatch 'uninstall|switchyardd' | Select-Object -First 1).FullName }
$app = Get-Process | Where-Object { $_.Path -eq $exe } | Select-Object -First 1
if (-not $app) { "Switchyard is not running"; exit 1 }
& $exe | Out-Null   # a second start only shows the main window
Start-Sleep 3
$windows = [W]::Of([uint32]$app.Id)
$main = $windows | Where-Object { [W]::Title($_) -eq 'Switchyard' } | Select-Object -First 1
$gauge = $windows | Where-Object { [W]::Title($_) -eq 'Switchyard usage' } | Select-Object -First 1
if (-not $main -or -not $gauge) { "main window or gauge not found: $(($windows | ForEach-Object { [W]::Title($_) }) -join ', ')"; exit 1 }
$g = New-Object W+RECT; [void][W]::GetWindowRect($gauge, [ref]$g)
$before = New-Object W+RECT; [void][W]::GetWindowRect($main, [ref]$before)
# Put the main window over the gauge, and use it.
[void][W]::ShowWindow($main, 1)
[void][W]::SetWindowPos($main, [IntPtr]::Zero, $g.L - 700, $g.T - 500, 1100, 700, 0x14)
[W]::Front($main); Start-Sleep -Milliseconds 1200
$front = 0; $under = 0; $changes = 0; $last = [W]::GetForegroundWindow()
1..50 | ForEach-Object {
  Start-Sleep -Milliseconds 200
  $now = [W]::GetForegroundWindow()
  if ($now -ne $last) { $changes++; $last = $now }
  if ($now -eq $main) { $front++ }
  if ([W]::Under($main, $gauge) -and -not [W]::Topmost($gauge)) { $under++ }
}
"in use and covering the gauge, 10 s: main in front $front/50, focus changes $changes, gauge behind it $under/50"
# Leave the window: the gauge is on top of everything again.
[W]::Front([W]::GetShellWindow()); Start-Sleep -Milliseconds 1500
"window left: gauge on top again = $([W]::Topmost($gauge)), gauge still visible = $([W]::IsWindowVisible($gauge))"
# Use it again without covering the gauge: the gauge stays on top.
[void][W]::SetWindowPos($main, [IntPtr]::Zero, 40, 40, 900, 600, 0x14)
[W]::Front($main); Start-Sleep -Milliseconds 1500
"in use but not covering: gauge on top = $([W]::Topmost($gauge)), main in front = $([W]::GetForegroundWindow() -eq $main)"
[void][W]::SetWindowPos($main, [IntPtr]::Zero, $before.L, $before.T, $before.R - $before.L, $before.B - $before.T, 0x14)
