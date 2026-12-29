Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class W32Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
Write-Output ("fg=" + [W32Fg]::GetForegroundWindow().ToInt64())
