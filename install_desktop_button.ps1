# Install the "关闭桥接" desktop shortcut for the MomoBit Feishu bridge.
param(
    [string]$ShortcutDir = [Environment]::GetFolderPath('Desktop'),
    [switch]$NoPopup
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$lnkPath = Join-Path $ShortcutDir '关闭桥接.lnk'
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$stopScript = Join-Path $here 'stop_bridge.ps1'
$iconPath = Join-Path $here 'close_bridge.ico'

function Show-Popup([string]$text) {
    if ($NoPopup) {
        Write-Host $text
        return
    }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show(
            $text,
            'MomoBit · 桌面按钮',
            'OK',
            'Information',
            'Button1',
            'DefaultDesktopOnly'
        ) | Out-Null
    } catch { }
}

try {
    if (-not (Test-Path -LiteralPath $stopScript)) {
        throw "找不到 stop_bridge.ps1：$stopScript"
    }
    if (-not (Test-Path -LiteralPath $ShortcutDir)) {
        throw "找不到桌面目录：$ShortcutDir"
    }
    if (-not (Test-Path -LiteralPath $iconPath)) {
        $iconPath = Join-Path $env:SystemRoot 'System32\shell32.dll'
        $iconLocation = $iconPath + ',27'
    } else {
        $iconLocation = $iconPath + ',0'
    }

    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($lnkPath)
    $sc.TargetPath = $psExe
    $sc.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $stopScript + '"'
    $sc.WorkingDirectory = $here
    $sc.IconLocation = $iconLocation
    $sc.Description = '关闭 MomoBit 飞书桥接'
    $sc.WindowStyle = 7
    $sc.Save()

    if (-not (Test-Path -LiteralPath $lnkPath)) {
        throw '快捷方式没有写成功'
    }

    Show-Popup "桌面按钮装好啦～`n`n以后双击桌面上的「关闭桥接」就能停掉飞书桥接。`n要重新开，双击 feishu-bot 里的 run_bridge.cmd 就行。"
    exit 0
} catch {
    Show-Popup "按钮没装成……`n`n$($_.Exception.Message)"
    exit 1
}
