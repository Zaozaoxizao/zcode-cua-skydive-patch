$ErrorActionPreference = 'Stop'
$helpers = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'ZCode.exe' -and $_.CommandLine -match 'cua-helper\\dist\\windows-helper\.js' }
foreach ($h in $helpers) {
  Write-Output ("HELPER pid=" + $h.ProcessId + " ppid=" + $h.ParentProcessId + " name=" + $h.Name)
}
if ($args -contains '--kill') {
  foreach ($h in $helpers) {
    Stop-Process -Id $h.ProcessId -Force
    Write-Output ("KILLED " + $h.ProcessId)
  }
  if (-not $helpers) { Write-Output 'NO_HELPER' }
}
