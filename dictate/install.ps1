# install.ps1 - register global hotkey + autostart for the voice input widget
# Run:  powershell -ExecutionPolicy Bypass -File install.ps1
# Undo: delete the two shortcuts printed at the end.

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ws  = New-Object -ComObject WScript.Shell

# 1) Desktop shortcut carrying the global hotkey.
#    Windows/Explorer owns the hotkey, so no background process is needed to watch it.
$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop 'Voice Input (WorkBuddy).lnk'
$lnk = $ws.CreateShortcut($lnkPath)
$lnk.TargetPath        = Join-Path $dir 'launch.cmd'
$lnk.WorkingDirectory  = $dir
$lnk.WindowStyle       = 7
$lnk.Hotkey            = 'Ctrl+Alt+V'
$lnk.IconLocation      = "$env:SystemRoot\System32\shell32.dll,138"
$lnk.Description       = 'Press Ctrl+Alt+V, speak, text is pasted into the focused window'
$lnk.Save()

# 2) Autostart the local server hidden, so the first hotkey press is instant.
$startup  = [Environment]::GetFolderPath('Startup')
$slnkPath = Join-Path $startup 'Voice Input Server.lnk'
$s = $ws.CreateShortcut($slnkPath)
$s.TargetPath       = 'wscript.exe'
$s.Arguments        = '"' + (Join-Path $dir 'serve.vbs') + '"'
$s.WorkingDirectory = $dir
$s.WindowStyle      = 7
$s.Save()

Write-Host ''
Write-Host 'Installed.' -ForegroundColor Green
Write-Host ('  Hotkey   : Ctrl+Alt+V  (global)')
Write-Host ('  Shortcut : ' + $lnkPath)
Write-Host ('  Autostart: ' + $slnkPath)
Write-Host ''
Write-Host 'Open the widget once to allow microphone access, then it works from any app.'
Write-Host 'To remove: delete those two .lnk files.'
