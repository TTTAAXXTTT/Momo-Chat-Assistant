param([string]$Python = 'python')

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$vendor = Join-Path $project 'vendor'
$runtime = Join-Path $vendor 'android-python'
$archive = Join-Path $vendor 'python-3.14.7-embeddable-amd64.zip'
$portable = Join-Path $runtime 'python.exe'
$expected = '76C3C0384AB3F822486F32450F3A4D20F5D65AD0EC32EE34290971AA0EB817E6'

& $Python -c "import sys, struct; assert sys.version_info[:2] == (3,14) and struct.calcsize('P') == 8"
if ($LASTEXITCODE) { throw '需要 Windows x64 的 Python 3.14 来准备依赖。' }
New-Item -ItemType Directory -Path $runtime -Force | Out-Null
if (!(Test-Path -LiteralPath $archive)) {
    curl.exe -fLSs --retry 2 --max-time 180 -o $archive https://www.python.org/ftp/python/3.14.7/python-3.14.7-embeddable-amd64.zip
    if ($LASTEXITCODE) { throw '下载 Python 嵌入运行时失败。' }
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) { throw 'Python 运行时散列不匹配。' }
tar.exe -xf $archive -C $runtime
if ($LASTEXITCODE) { throw '解压 Python 运行时失败。' }
$signature = Get-AuthenticodeSignature -LiteralPath $portable
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Python Software Foundation') {
    throw 'Python 运行时发布者验证失败。'
}
$env:PIP_CACHE_DIR = Join-Path $vendor 'pip-cache'
& $Python -m pip install --disable-pip-version-check --only-binary=:all: --target (Join-Path $runtime 'deps') -r (Join-Path $PSScriptRoot 'requirements-android.txt')
if ($LASTEXITCODE) { throw '安装 Android 桥接依赖失败。' }
@('python314.zip','.','deps','import site') | Set-Content -LiteralPath (Join-Path $runtime 'python314._pth') -Encoding ascii
& $portable -B -c "import uiautomator2; import adbutils; print('Android bridge runtime ready')"
if ($LASTEXITCODE) { throw 'Android 桥接运行时未通过自检。' }
