param([int]$Hwnd, [switch]$Maximize)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class W32Focus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
}
"@
$h = [IntPtr]$Hwnd
if ($Maximize) { [W32Focus]::ShowWindow($h, 3) | Out-Null } else { [W32Focus]::ShowWindow($h, 9) | Out-Null }
[W32Focus]::BringWindowToTop($h) | Out-Null
[W32Focus]::SetForegroundWindow($h) | Out-Null
Write-Output ("focused " + $Hwnd + " maximize=" + [bool]$Maximize)
