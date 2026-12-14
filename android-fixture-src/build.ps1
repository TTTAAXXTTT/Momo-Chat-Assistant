param(
    [Parameter(Mandatory = $true)][string]$Jdk,
    [Parameter(Mandatory = $true)][string]$AndroidJar,
    [Parameter(Mandatory = $true)][string]$BuildTools,
    [string]$Output = (Join-Path $PSScriptRoot 'fixture.apk')
)

$ErrorActionPreference = 'Stop'
$jdkPath = (Resolve-Path -LiteralPath $Jdk).Path
$platform = (Resolve-Path -LiteralPath $AndroidJar).Path
$sdk = (Resolve-Path -LiteralPath $BuildTools).Path
$build = Join-Path $PSScriptRoot 'build'
[void](New-Item -ItemType Directory -Path $build -Force)
$temp = Join-Path $build ([guid]::NewGuid().ToString('N'))
$generated = Join-Path $temp 'generated'
$classes = Join-Path $temp 'classes'
$dex = Join-Path $temp 'dex'
[void](New-Item -ItemType Directory -Path $temp,$generated,$classes,$dex)

function Run([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Build command failed ($LASTEXITCODE) for $Program" }
}

$aapt = Join-Path $sdk 'aapt2.exe'
$java = Join-Path $jdkPath 'bin\java.exe'
$javac = Join-Path $jdkPath 'bin\javac.exe'
$keytool = Join-Path $jdkPath 'bin\keytool.exe'
$d8 = Join-Path $sdk 'lib\d8.jar'
$signer = Join-Path $sdk 'lib\apksigner.jar'
$zipalign = Join-Path $sdk 'zipalign.exe'
$resources = Join-Path $temp 'resources.zip'
$unsigned = Join-Path $temp 'unsigned.apk'
$aligned = Join-Path $temp 'aligned.apk'
$manifest = Join-Path $PSScriptRoot 'AndroidManifest.xml'
Run $aapt @('compile','--dir',(Join-Path $PSScriptRoot 'res'),'-o',$resources)
Run $aapt @('link','-I',$platform,'--manifest',$manifest,'--java',$generated,'-o',$unsigned,$resources)

$main = Join-Path $PSScriptRoot 'src\work\liaoran\fixture\MainActivity.java'
$resourcesClass = Join-Path $generated 'work\liaoran\fixture\R.java'
Run $javac @('-encoding','UTF-8','-source','8','-target','8','-classpath',$platform,'-d',$classes,$resourcesClass,$main)
$classFiles = @(Get-ChildItem -LiteralPath $classes -File -Recurse -Filter '*.class' | ForEach-Object FullName)
Run $java (@('-cp',$d8,'com.android.tools.r8.D8','--min-api','23','--lib',$platform,'--output',$dex) + $classFiles)

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::Open($unsigned, [System.IO.Compression.ZipArchiveMode]::Update)
try {
    $dexFile = Join-Path $dex 'classes.dex'
    [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$dexFile,'classes.dex')
} finally {
    $archive.Dispose()
}

Run $zipalign @('-f','4',$unsigned,$aligned)
$keyPath = Join-Path $build 'fixture-debug.jks'
if (!(Test-Path -LiteralPath $keyPath)) {
    Run $keytool @('-genkeypair','-keystore',$keyPath,'-storepass','android','-keypass','android',
        '-keyalg','RSA','-keysize','2048','-validity','10000','-alias','androiddebugkey',
        '-dname','CN=Liaoran Local Fixture,O=Liaoran Test,C=CN','-noprompt')
}
$apk = [System.IO.Path]::GetFullPath($Output)
Run $java @('-jar',$signer,'sign','--ks',$keyPath,'--ks-key-alias','androiddebugkey','--ks-pass','pass:android',
    '--key-pass','pass:android','--out',$apk,$aligned)
Run $java @('-jar',$signer,'verify','--verbose',$apk)
Write-Output $apk
