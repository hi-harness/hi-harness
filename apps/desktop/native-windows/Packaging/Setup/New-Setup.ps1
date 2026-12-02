param(
    [Parameter(Mandatory)][string]$Package,
    [Parameter(Mandatory)][string]$EditionPackaging,
    [string]$Output,
    [string]$WebView2Installer,
    [ValidateSet('Release','LocalCandidate','Test')][string]$Flavor = 'Release'
)
$ErrorActionPreference = 'Stop'
# Node can inherit a different PowerShell edition's module path from the caller.
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + [IO.Path]::PathSeparator + $env:PSModulePath
$msix = (Resolve-Path -LiteralPath $Package).ProviderPath
$signTool = (Get-Command signtool.exe -CommandType Application | Select-Object -First 1).Source
$signer = Get-AuthenticodeSignature -LiteralPath $msix
if ($signer.Status -ne 'Valid') { throw 'A valid MSIX signature is required.' }
$cert = $signer.SignerCertificate
$localPublisher = 'CN=HH Desktop Local Test'
if ($Flavor -eq 'Release') {
    if ($cert.Subject -eq $localPublisher -or $cert.Subject -ne $env:HH_MSIX_PUBLISHER -or
        $cert.Thumbprint -ne $env:HH_MSIX_CERT_SHA1 -or !$signer.TimeStamperCertificate) {
        throw 'A timestamped MSIX signed by the configured company publisher is required.'
    }
    $timestamp = [uri]$env:HH_MSIX_TIMESTAMP_URL
    if (!$timestamp.IsAbsoluteUri -or $timestamp.Scheme -notin @('http', 'https')) { throw 'Set HH_MSIX_TIMESTAMP_URL to an HTTP(S) RFC 3161 timestamp service.' }
} elseif ($cert.Subject -ne $localPublisher) { throw 'Expected the local test publisher.' }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($msix)
try {
    $manifest = [xml]::new()
    $stream = $archive.GetEntry('AppxManifest.xml').Open()
    try { $manifest.Load($stream) } finally { $stream.Dispose() }
    $identity = $manifest.Package.Identity
    $expected = [xml]([IO.File]::ReadAllText((Join-Path $EditionPackaging 'AppxManifest.xml')))
    if ($identity.Name -ne $expected.Package.Identity.Name -or $identity.Publisher -ne $cert.Subject -or
        $identity.ProcessorArchitecture -ne 'x64') { throw 'Unexpected package identity.' }
    $version = ([version]$identity.Version).ToString(4)
} finally { $archive.Dispose() }

if (!$Output) {
    if ($Flavor -ne 'Test') { throw 'Specify a new .exe output file.' }
    $timezone = [TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time')
    $buildTime = [TimeZoneInfo]::ConvertTime([DateTimeOffset]::UtcNow, $timezone).ToString('yyyyMMddHHmm')
    $Output = Join-Path ([IO.Path]::GetDirectoryName($msix)) "hi-harness-$version-$buildTime-X64.exe"
}
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
if ([IO.Path]::GetExtension($target) -ne '.exe' -or (Test-Path -LiteralPath $target)) {
    throw 'Choose a new .exe output file.'
}
if ($Flavor -eq 'LocalCandidate' -and !$target.EndsWith('-LOCAL-TEST.exe',[StringComparison]::OrdinalIgnoreCase)) {
    throw 'Local validation installers must end in -LOCAL-TEST.exe.'
}

$dir = [IO.Directory]::CreateDirectory((Join-Path ([IO.Path]::GetDirectoryName($target)) ([guid]::NewGuid().ToString('N')))).FullName
$exe = Join-Path $dir 'Setup.exe'
$source = Join-Path $dir 'Setup.cs'
$winManifest = Join-Path $dir 'setup.manifest'
$certificateFile = Join-Path $dir 'publisher.cer'
$bootstrapper = Join-Path $dir 'WebView2Setup.exe'
try {
    if ($WebView2Installer) {
        $web = (Resolve-Path -LiteralPath $WebView2Installer).ProviderPath
    } else {
        Invoke-WebRequest -UseBasicParsing -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $bootstrapper
        $web = $bootstrapper
    }
    $webSigner = Get-AuthenticodeSignature -LiteralPath $web
    if ($webSigner.Status -ne 'Valid' -or $webSigner.SignerCertificate.GetNameInfo('SimpleName',$false) -ne 'Microsoft Corporation') {
        throw 'Expected a Microsoft-signed WebView2 installer.'
    }
    $title = 'hi harness Setup'
    $identityName = "$($identity.Name).Setup"
    $options = @()
    if ($Flavor -eq 'Test') {
        $identityName = "$($identity.Name).Test.Setup"
        [IO.File]::WriteAllBytes($certificateFile, $cert.RawData)
        $options = @('/define:ENROLL_TEST_CERT', "/resource:$certificateFile,publisher.cer")
    } elseif ($Flavor -eq 'LocalCandidate') {
        $title = 'hi harness Setup Validation (Local Test)'
        $identityName = "$($identity.Name).LocalCandidate.Setup"
        $options = @('/define:LOCAL_CANDIDATE')
    }
    $hostSource = (Resolve-Path (Join-Path $PSScriptRoot '../..')).ProviderPath
    $edition = Join-Path $EditionPackaging 'Setup/SetupEdition.cs'
    $text = [IO.File]::ReadAllText((Join-Path $hostSource 'Packaging/Setup/Setup.cs.in')).Replace('{{PACKAGE_ID}}',$identity.Name).Replace('{{VERSION}}', $version)
    $text = $text.Replace('{{TITLE}}',$title).Replace('{{SIGNER}}',$cert.Thumbprint)
    $text = $text.Replace('{{PUBLISHER_BASE64}}',[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cert.Subject)))
    $text = $text.Replace('{{PACKAGE_HASH}}', (Get-FileHash -LiteralPath $msix).Hash)
    $text = $text.Replace('{{WEB_HASH}}', (Get-FileHash -LiteralPath $web).Hash)
    [IO.File]::WriteAllText($source, $text, [Text.UTF8Encoding]::new($true))
    $xml = [IO.File]::ReadAllText((Join-Path $hostSource 'Packaging/Setup/setup.manifest.in')).Replace('{{VERSION}}',$version).Replace('{{SETUP_ID}}',$identityName)
    [IO.File]::WriteAllText($winManifest, $xml)
    $icon = (Resolve-Path (Join-Path $hostSource 'HH.Desktop.Windows/Assets/HH.ico')).ProviderPath
    & "$env:SystemRoot/Microsoft.NET/Framework64/v4.0.30319/csc.exe" /nologo /target:winexe /platform:x64 /optimize+ `
        "/win32icon:$icon" "/win32manifest:$winManifest" "/out:$exe" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll `
        "/reference:$env:SystemRoot/System32/WinMetadata/Windows.Foundation.winmd" `
        "/reference:$env:SystemRoot/System32/WinMetadata/Windows.Management.winmd" `
        "/reference:$env:SystemRoot/Microsoft.NET/assembly/GAC_MSIL/System.Runtime/v4.0_4.0.0.0__b03f5f7f11d50a3a/System.Runtime.dll" `
        "/resource:$msix,HH.msix" "/resource:$web,WebView2Setup.exe" @options $source $edition
    if ($LASTEXITCODE) { throw 'Setup compilation failed.' }
    $signArgs = @('sign','/fd','SHA256','/sha1',$cert.Thumbprint)
    if ($Flavor -eq 'Release') { $signArgs += @('/tr',$timestamp.AbsoluteUri,'/td','SHA256') }
    & $signTool @signArgs $exe
    if ($LASTEXITCODE) { throw 'Setup signing failed.' }
    $verifyArgs = @('verify','/pa','/all')
    if ($Flavor -eq 'Release') { $verifyArgs += '/tw' }
    & $signTool @verifyArgs $exe
    if ($LASTEXITCODE) { throw 'Setup signature or timestamp verification failed.' }
    [IO.File]::Move($exe, $target)
    Get-FileHash -LiteralPath $target
} finally {
    foreach ($file in @($source,$winManifest,$certificateFile,$bootstrapper,$exe)) { [IO.File]::Delete($file) }
    [IO.Directory]::Delete($dir)
}
