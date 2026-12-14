param(
    [Parameter(Mandatory = $true)][string]$Installer,
    [string]$TestRoot = [System.IO.Path]::GetTempPath()
)

$ErrorActionPreference = 'Stop'
$package = (Resolve-Path -LiteralPath $Installer).Path
$keys = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$alreadyInstalled = Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue |
    Where-Object DisplayName -eq '聊然陌陌'
if ($alreadyInstalled) { throw '检测到既有聊然陌陌安装，请使用独立 Windows 测试账户' }

$scratch = (Resolve-Path -LiteralPath $TestRoot).Path
$testPath = Join-Path $scratch ('liaoran-setup-test-' + [guid]::NewGuid().ToString('N'))
if ($testPath -match '\s') { throw '测试临时目录路径需要为 NSIS 的 /D 参数提供不含空格的路径' }
$previousTemp = $env:TEMP
$previousTmp = $env:TMP
try {
    $env:TEMP = $scratch
    $env:TMP = $scratch
    $setup = Start-Process -FilePath $package -ArgumentList @('/S', "/D=$testPath") -WindowStyle Hidden -Wait -PassThru
    if ($setup.ExitCode -ne 0) { throw "安装器退出码 $($setup.ExitCode)" }
    $executable = Join-Path $testPath 'LiaoranMomo.exe'
    if (!(Test-Path -LiteralPath $executable)) { throw '测试位置缺少安装后的程序' }
    node (Join-Path $PSScriptRoot 'verify-release.cjs') $executable
    if ($LASTEXITCODE -ne 0) { throw '已安装程序的完整性检查失败' }
    Write-Output 'Windows NSIS installation passed'
} finally {
    if (Test-Path -LiteralPath $testPath) {
        $uninstaller = Get-ChildItem -LiteralPath $testPath -Filter 'Uninstall*.exe' -File | Select-Object -First 1
        if ($uninstaller) {
            $result = Start-Process -FilePath $uninstaller.FullName -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
            if ($result.ExitCode -eq 0) { Write-Output 'Windows NSIS uninstallation passed' }
            else { Write-Warning "测试卸载器退出码 $($result.ExitCode)" }
        }
    }
    $env:TEMP = $previousTemp
    $env:TMP = $previousTmp
}
