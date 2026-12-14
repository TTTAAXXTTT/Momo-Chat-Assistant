[CmdletBinding()]
param(
    [string]$AdbPath = $env:LIAORAN_ANDROID_ADB,
    [string]$Serial,
    [ValidateRange(0, 300)][int]$WaitSeconds = 0
)

$ErrorActionPreference = 'Stop'
$package = 'com.immomo.momo'
if (!$AdbPath) {
    $bundled = Join-Path (Split-Path $PSScriptRoot -Parent) 'vendor\android-python\deps\adbutils\binaries\adb.exe'
    if (Test-Path -LiteralPath $bundled -PathType Leaf) { $AdbPath = $bundled }
    else { $AdbPath = (Get-Command adb.exe -ErrorAction Stop).Source }
}
$adb = (Resolve-Path -LiteralPath $AdbPath).Path
if ($Serial -and $Serial -notmatch '^[A-Za-z0-9._-]+$') { throw '请指定 USB 设备序列号。' }

function Read-Adb([string[]]$Arguments) {
    $lines = & $adb @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) { throw "ADB 查询失败（退出码 $LASTEXITCODE）。" }
    ($lines | ForEach-Object { [string]$_ }) -join "`n"
}

function Get-UsbDevices {
    foreach ($line in ((Read-Adb @('devices','-l')) -split "\r?\n")) {
        $match = [regex]::Match($line,'^(?<serial>[A-Za-z0-9._-]+)\s+(?<state>device|offline|unauthorized)(?:\s|$)')
        if ($match.Success -and $match.Groups['serial'].Value -notmatch '^emulator-') {
            [pscustomobject]@{ serial=$match.Groups['serial'].Value; state=$match.Groups['state'].Value }
        }
    }
}

$deadline = [DateTime]::UtcNow.AddSeconds($WaitSeconds)
do {
    $devices = @(Get-UsbDevices | Where-Object { !$Serial -or $_.serial -eq $Serial })
    $ready = @($devices | Where-Object state -eq 'device')
    if ($ready.Count -or [DateTime]::UtcNow -ge $deadline) { break }
    Start-Sleep -Seconds 2
} while ($true)

if (!$ready.Count) {
    $state = if ($devices.state -contains 'unauthorized') { 'usb-authorization-needed' }
        elseif ($devices.state -contains 'offline') { 'usb-offline' } else { 'usb-device-not-found' }
    [pscustomobject]@{ status=$state; package=$package } | ConvertTo-Json -Compress
    return
}
if ($ready.Count -gt 1) {
    [pscustomobject]@{ status='select-test-device'; package=$package; deviceCount=$ready.Count } | ConvertTo-Json -Compress
    return
}

$target = $ready[0].serial
$commandPrefix = @('-s',$target,'shell')
$emulated = @('ro.kernel.qemu','ro.boot.qemu') | ForEach-Object {
    (Read-Adb ($commandPrefix + @('getprop',$_))).Trim()
}
if ($emulated -contains '1') {
    [pscustomobject]@{ status='emulator-detected'; package=$package } | ConvertTo-Json -Compress
    return
}
$model = (Read-Adb ($commandPrefix + @('getprop','ro.product.model'))).Trim()
$android = (Read-Adb ($commandPrefix + @('getprop','ro.build.version.release'))).Trim()
$packages = Read-Adb ($commandPrefix + @('pm','list','packages',$package))
if ($packages -notmatch '(?m)^package:com\.immomo\.momo\s*$') {
    [pscustomobject]@{ status='momo-not-installed'; package=$package; model=$model; android=$android } | ConvertTo-Json -Compress
    return
}
$details = Read-Adb ($commandPrefix + @('dumpsys','package',$package))
$version = [regex]::Match($details,'(?m)^\s*versionName=([^\r\n]+)').Groups[1].Value.Trim()
$code = [regex]::Match($details,'(?m)^\s*versionCode=(\d+)').Groups[1].Value
[pscustomobject]@{
    status='momo-present'
    package=$package
    model=$model
    android=$android
    version=$version
    versionCode=$code
} | ConvertTo-Json -Compress
