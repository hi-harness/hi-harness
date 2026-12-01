[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Package,
    [string]$WebView2Installer
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Version.Build -lt 22000 -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
    throw 'Run the installer from 64-bit PowerShell on Windows 11 x64.'
}
$packagePath = (Resolve-Path -LiteralPath $Package).ProviderPath
if ([IO.Path]::GetExtension($packagePath) -ne '.msix') { throw 'Expected an MSIX package.' }

function Test-WebView2 {
    $client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    foreach ($key in @("HKCU:\SOFTWARE\$client", "HKLM:\SOFTWARE\WOW6432Node\$client")) {
        $item = Get-ItemProperty -LiteralPath $key -Name pv -ErrorAction SilentlyContinue
        $version = $null
        if ($item -and [version]::TryParse($item.pv, [ref]$version) -and $version -gt [version]'0.0.0.0') {
            return $true
        }
    }
    return $false
}

if (-not (Test-WebView2)) {
    $temporary = $null
    try {
        if ($WebView2Installer) {
            $installer = (Resolve-Path -LiteralPath $WebView2Installer).ProviderPath
        } else {
            $temporary = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()))
            $installer = Join-Path $temporary.FullName 'MicrosoftEdgeWebview2Setup.exe'
            Invoke-WebRequest -UseBasicParsing -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $installer
        }
        $signature = Get-AuthenticodeSignature -LiteralPath $installer
        if ($signature.Status -ne 'Valid' -or
            $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -ne 'Microsoft Corporation') {
            throw 'A valid Microsoft-signed WebView2 installer is required.'
        }
        $setup = Start-Process -FilePath $installer -ArgumentList '/silent','/install' -PassThru -Wait
        if ($setup.ExitCode -ne 0 -or -not (Test-WebView2)) { throw "WebView2 setup failed ($($setup.ExitCode))." }
    } finally {
        if ($temporary) { Remove-Item -LiteralPath $temporary.FullName -Recurse -Force }
    }
}
Add-AppxPackage -Path $packagePath -ErrorAction Stop
