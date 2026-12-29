param([int]$X = 100, [int]$Y = 300)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class W32Click {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
}
"@
[W32Click]::SetCursorPos($X, $Y) | Out-Null
Start-Sleep -Milliseconds 50
[W32Click]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 40
[W32Click]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
Write-Output "real click $X,$Y"
