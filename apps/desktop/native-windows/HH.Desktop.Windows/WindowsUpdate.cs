using System;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Text.Json;
using System.Threading.Tasks;
using System.Xml;
using System.Xml.Linq;

namespace HH.Desktop.Windows;

internal sealed class WindowsUpdate(HttpClient? feedClient = null, HttpClient? assetClient = null)
{
    private static readonly HttpClient http = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }) {
        Timeout = TimeSpan.FromSeconds(15), MaxResponseContentBufferSize = 65536
    };
    internal Uri? Download { get; private set; }
    private GitHubReleaseUpdate.Release? githubRelease;
    private DateTimeOffset? checkedAt;
    private bool busy;
    private bool checking;
    private int? percent;
    private string? phase;
    private bool configuredForGitHub;
    private string? directory;
    private Version? packageVersion;
    private string? publisher;

    private string GitHubStatus() => JsonSerializer.Serialize(new {
        supported = true, provider = "github", packageVersion = packageVersion!.ToString(),
        checking, busy, phase, downloadPercent = percent, checkedAt,
        downloaded = githubRelease?.Installer is { } installer && File.Exists(GitHubReleaseUpdate.LocalPath(installer, directory!)),
        result = githubRelease == null ? null : new {
            state = githubRelease.State, currentVersion = packageVersion!.ToString(),
            latestVersion = githubRelease.Version?.ToString(), notes = githubRelease.Notes
        }
    });

    internal async Task<string> Status(string resources, bool check, string? data = null)
    {
        var manifest = XElement.Load(Path.Combine(resources, "..", "AppxManifest.xml"));
        var identity = manifest.Element(manifest.Name.Namespace + "Identity") ?? throw new InvalidDataException();
        var current = PackageVersion((string?)identity.Attribute("Version"));
        using var config = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(resources, "release-config.json")));
        if (config.RootElement.TryGetProperty("githubReleaseRepository", out var repository)) {
            configuredForGitHub = true;
            packageVersion = current;
            publisher = (string?)identity.Attribute("Publisher") ?? throw new InvalidDataException();
            directory = Path.Combine(data ?? throw new InvalidDataException(), "desktop-update");
            if (check && !busy && !checking) {
                checking = true;
                try {
                    githubRelease = await new GitHubReleaseUpdate(repository.GetString() ?? "").Check(current, feedClient);
                } finally {
                    checkedAt = DateTimeOffset.UtcNow;
                    checking = false;
                }
            }
            return GitHubStatus();
        }
        Download = null;
        var exe = config.RootElement.TryGetProperty("windowsReleaseURL", out var field);
        var configured = exe || config.RootElement.TryGetProperty("windowsAppInstallerURL", out field);
        var feed = configured ? Https(field.GetString()) : null;
        object? result = null;
        if (check && feed != null) {
            using var request = new HttpRequestMessage(HttpMethod.Get, feed);
            if (exe) request.Headers.Accept.ParseAdd("application/json");
            using var response = await (feedClient ?? http).SendAsync(request);
            response.EnsureSuccessStatusCode();
            using var stream = await response.Content.ReadAsStreamAsync();
            var release = exe ? ReadExeRelease(stream, identity) : ReadMsixRelease(stream, identity);
            if (release == null) result = new { state = "no_release", currentVersion = current.ToString() };
            else {
                bool available = release.Version > current;
                result = new { state = available ? "update_available" : "up_to_date",
                    currentVersion = current.ToString(), latestVersion = release.Version.ToString(), notes = release.Notes };
                if (available) Download = release.Url;
            }
        }
        return JsonSerializer.Serialize(new { supported = configured, manualWindows = true,
            packageVersion = current.ToString(), result, checkedAt = result == null ? (DateTimeOffset?)null : DateTimeOffset.UtcNow });
    }

    internal void Open()
    {
        var url = Download ?? throw new InvalidOperationException();
        Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })?.Dispose();
    }

    internal async Task<string?> DownloadUpdate(Action<string> changed)
    {
        if (!configuredForGitHub) { Open(); return null; }
        if (busy || checking || githubRelease?.Installer is not { } asset) return GitHubStatus();
        busy = true;
        phase = "downloading";
        percent = 0;
        try {
            changed(GitHubStatus());
            await GitHubReleaseUpdate.Download(asset, directory!, value => {
                percent = value;
                changed(GitHubStatus());
            }, client: assetClient, verifying: () => {
                phase = "verifying";
                changed(GitHubStatus());
            });
        } finally {
            busy = false;
            phase = null;
            percent = null;
            changed(GitHubStatus());
        }
        return GitHubStatus();
    }

    internal async Task<string?> OpenUpdate()
    {
        if (!configuredForGitHub) { Open(); return null; }
        if (busy || checking || githubRelease?.Installer is not { } asset) return GitHubStatus();
        busy = true;
        phase = "verifying";
        var path = GitHubReleaseUpdate.LocalPath(asset, directory!);
        try {
            using var locked = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            try {
                await GitHubReleaseUpdate.Verify(path, asset);
                await VerifySignature(path, publisher!);
            }
            catch { locked.Dispose(); File.Delete(path); throw; }
            Process.Start(new ProcessStartInfo(path) { UseShellExecute = true })?.Dispose();
        } finally {
            busy = false;
            phase = null;
        }
        return GitHubStatus();
    }

    internal static async Task VerifySignature(string path, string expectedPublisher)
    {
        var verifier = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe")) {
            UseShellExecute = false, CreateNoWindow = true
        };
        foreach (var argument in new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference = 'Stop'; $env:PSModulePath = Join-Path $PSHOME 'Modules'; " +
            "$s = Get-AuthenticodeSignature -LiteralPath $env:HH_UPDATE_FILE; " +
            "if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -ne $env:HH_UPDATE_PUBLISHER) { exit 1 }; exit 0" })
            verifier.ArgumentList.Add(argument);
        verifier.Environment["HH_UPDATE_FILE"] = path;
        verifier.Environment["HH_UPDATE_PUBLISHER"] = expectedPublisher;
        using var check = Process.Start(verifier) ?? throw new InvalidDataException("Installer signature verification failed.");
        using var deadline = new System.Threading.CancellationTokenSource(TimeSpan.FromSeconds(45));
        try { await check.WaitForExitAsync(deadline.Token); }
        catch (OperationCanceledException) { if (!check.HasExited) check.Kill(); throw; }
        if (check.ExitCode != 0) throw new InvalidDataException("Installer signature or publisher does not match.");
    }

    private sealed record Release(Version Version, Uri Url, string? Notes = null);

    private static Release? ReadExeRelease(Stream stream, XElement identity)
    {
        using var doc = JsonDocument.Parse(stream);
        var release = doc.RootElement.GetProperty("release");
        if (release.ValueKind == JsonValueKind.Null) return null;
        RequireIdentity(identity, release.GetProperty("name").GetString(),
            release.GetProperty("publisher").GetString(), release.GetProperty("architecture").GetString());
        var url = Https(release.GetProperty("url").GetString());
        if (!url.AbsolutePath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
        return new Release(PackageVersion(release.GetProperty("version").GetString()), url,
            release.TryGetProperty("notes", out var notes) ? notes.GetString() : null);
    }

    private static Release ReadMsixRelease(Stream stream, XElement identity)
    {
        using var reader = XmlReader.Create(stream, new XmlReaderSettings {
            DtdProcessing = DtdProcessing.Prohibit, MaxCharactersInDocument = 65536
        });
        var root = XElement.Load(reader);
        var ns = root.Name.Namespace;
        if (root.Name.LocalName != "AppInstaller" || ns.NamespaceName is not
            ("http://schemas.microsoft.com/appx/appinstaller/2017" or "http://schemas.microsoft.com/appx/appinstaller/2017/2" or
             "http://schemas.microsoft.com/appx/appinstaller/2018" or "http://schemas.microsoft.com/appx/appinstaller/2021"))
            throw new InvalidDataException();
        var package = root.Element(ns + "MainPackage") ?? throw new InvalidDataException();
        RequireIdentity(identity, (string?)package.Attribute("Name"), (string?)package.Attribute("Publisher"),
            (string?)package.Attribute("ProcessorArchitecture"));
        var url = Https((string?)package.Attribute("Uri"));
        if (!url.AbsolutePath.EndsWith(".msix", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
        return new Release(PackageVersion((string?)package.Attribute("Version")), url);
    }

    private static void RequireIdentity(XElement identity, string? name, string? publisher, string? architecture)
    {
        if (name == null || publisher == null || architecture == null ||
            name != (string?)identity.Attribute("Name") || publisher != (string?)identity.Attribute("Publisher") ||
            architecture != (string?)identity.Attribute("ProcessorArchitecture")) throw new InvalidDataException();
    }

    private static Version PackageVersion(string? version) =>
        Version.TryParse(version, out var v) && v.Revision >= 0 &&
        v.Major <= ushort.MaxValue && v.Minor <= ushort.MaxValue && v.Build <= ushort.MaxValue && v.Revision <= ushort.MaxValue
            ? v : throw new InvalidDataException();

    private static Uri Https(string? value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.Scheme == "https" && uri.UserInfo.Length == 0 &&
        uri.Fragment.Length == 0
            ? uri : throw new InvalidDataException();
}
