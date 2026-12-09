#Requires -RunAsAdministrator
<#
  Registers mr-hulu1 as a scheduled task that starts when Windows boots (no login needed, runs as
  SYSTEM) and comes back if it ever stops. Run once from an elevated PowerShell in the project folder:

      powershell -ExecutionPolicy Bypass -File deploy\install-windows-task.ps1

  Check:   Get-ScheduledTask mr-hulu1 | Get-ScheduledTaskInfo
  Logs:    logs\proxy-<port>.log in the project folder
  Pause:   Disable-ScheduledTask mr-hulu1; Stop-ScheduledTask mr-hulu1
  Resume:  Enable-ScheduledTask mr-hulu1; Start-ScheduledTask mr-hulu1
  Remove:  Unregister-ScheduledTask mr-hulu1 -Confirm:$false
#>
param(
    [string]$TaskName = 'mr-hulu1'
)
$ErrorActionPreference = 'Stop'

$projectDir = Split-Path -Parent $PSScriptRoot
$startJs = Join-Path $projectDir 'start.js'
if (-not (Test-Path $startJs)) { throw "start.js not found in $projectDir" }
$node = (Get-Command node.exe).Source

$action = New-ScheduledTaskAction -Execute $node -Argument "`"$startJs`"" -WorkingDirectory $projectDir
$triggers = @(
    (New-ScheduledTaskTrigger -AtStartup),
    # Safety net: try to start every 5 minutes. While start.js is running these are ignored (IgnoreNew).
    (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5))
)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host "Scheduled task '$TaskName' registered and started: $node `"$startJs`" (as SYSTEM, at every boot)."
Write-Host "Logs: $projectDir\logs"
