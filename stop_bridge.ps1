# MomoBit Feishu bridge - stop button backend.
# Invoked by the desktop shortcut; only stops feishu-bot\bridge.py, never other Python processes.
param([switch]$DryRun)

$ErrorActionPreference = 'SilentlyContinue'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path $here '.cache'
$logFile = Join-Path $logDir 'stop.log'

function Write-StopLog([string]$text) {
    try {
        if (-not (Test-Path -LiteralPath $logDir)) {
            New-Item -ItemType Directory -Path $logDir -Force | Out-Null
        }
        $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $text
        Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
    } catch { }
}

function Show-Popup([string]$text) {
    if ($DryRun) {
        Write-Output $text
        return
    }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show(
            $text,
            'MomoBit · 飞书桥接',
            'OK',
            'Information',
            'Button1',
            'DefaultDesktopOnly'
        ) | Out-Null
    } catch { }
}

# Find only python processes whose command line points at this bridge.py.
try {
    $all = Get-CimInstance Win32_Process -ErrorAction Stop
} catch {
    Write-StopLog ("WMI query failed: " + $_.Exception.Message)
    Show-Popup "没能读到进程列表，桥接可能还在跑。`n可以手动关掉运行桥接的那个黑窗口。"
    exit 1
}

$targets = @(
    $all | Where-Object {
        $_.ProcessId -ne $PID -and
        $_.Name -match '^pythonw?\.exe$' -and
        $_.CommandLine -and
        $_.CommandLine -match 'feishu-bot[\\/]+bridge\.py'
    }
)

if ($DryRun) {
    if ($targets.Count -eq 0) {
        'none'
    } else {
        $targets | ForEach-Object { 'pid={0} parent={1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }
    }
    exit 0
}

if ($targets.Count -eq 0) {
    Write-StopLog 'no bridge process found'
    Show-Popup "桥接现在没在跑呀，不用关啦 ฅ^•ﻌ•^ฅ`n`n需要的时候双击 feishu-bot 里的 run_bridge.cmd 就能开。"
    exit 1
}

$stopped = 0
foreach ($proc in $targets) {
    $targetPid = [int]$proc.ProcessId
    $parentPid = [int]$proc.ParentProcessId
    $parent = $null
    try {
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$parentPid" -ErrorAction Stop
    } catch { }

    Write-StopLog "stopping bridge pid=$targetPid parent=$parentPid"
    & taskkill.exe /PID $targetPid /T /F 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $stopped++ }

    # If launched by double-clicking run_bridge.cmd, close that paused console window too.
    if ($parent -and $parent.Name -eq 'cmd.exe' -and $parent.CommandLine -match 'run_bridge\.cmd') {
        & taskkill.exe /PID $parentPid /T /F 2>$null | Out-Null
        Write-StopLog "closed launcher cmd pid=$parentPid"
    }
}

if ($stopped -gt 0) {
    Write-StopLog "bridge stopped count=$stopped"
    Show-Popup "桥接已经关掉啦～（$stopped 个进程）`n`n下次要用，双击 feishu-bot 里的 run_bridge.cmd 就行。"
    exit 0
} else {
    Write-StopLog 'taskkill failed'
    Show-Popup "桥接还在跑，没关掉……`n可能是权限不够，手动关掉运行桥接的窗口也可以。"
    exit 1
}
