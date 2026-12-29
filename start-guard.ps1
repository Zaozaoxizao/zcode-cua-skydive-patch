param(
  [string]$NodeExe = "C:\Program Files\nodejs\node.exe",
  [string]$GuardScript = "",
  [string]$WorkDir = ""
)
if (-not $GuardScript) { $GuardScript = Join-Path $PSScriptRoot "guard.mjs" }
if (-not $WorkDir) { $WorkDir = $PSScriptRoot }
$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$cmd = '"' + $NodeExe + '" --max-old-space-size=64 "' + $GuardScript + '"'
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $cmd
  CurrentDirectory = $WorkDir
  ProcessStartupInformation = $si
}
Write-Output ("pid=" + $r.ProcessId + " rc=" + $r.ReturnValue)
