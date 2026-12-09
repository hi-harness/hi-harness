using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace HH.Desktop.Windows;

internal sealed partial class GitHubReleaseUpdate(string repository)
{
    private const long MaxInstallerBytes = 2L * 1024 * 1024 * 1024;
    private static readonly HttpClient api = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }) {
        Timeout = TimeSpan.FromSeconds(15), MaxResponseContentBufferSize = 1024 * 1024
    };
    private static readonly HttpClient assets = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false });
    internal sealed record Asset(string Name, Uri Url, long Size, string Digest);
    internal sealed record Release(string State, Version? Version, string? Notes = null, Asset? Installer = null);

    [GeneratedRegex(@"\A[A-Za-z0-9_-]+/[A-Za-z0-9_-][A-Za-z0-9_.-]*\z")]
    private static partial Regex RepositoryPattern();
    [GeneratedRegex(@"\Av(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\z")]
    private static partial Regex TagPattern();
    [GeneratedRegex(@"\Asha256:[a-fA-F0-9]{64}\z")]
    private static partial Regex DigestPattern();

    [GeneratedRegex(@"\A[a-f0-9]{64}-(?:HH-Public|hi-harness)-(?:Setup-)?[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+-x64\.(?:exe|msix)\z")]
    private static partial Regex CachedInstallerPattern();

    internal async Task<Release> Check(Version current, HttpClient? client = null)
    {
        if (!RepositoryPattern().IsMatch(repository)) throw new InvalidDataException();
        using var request = new HttpRequestMessage(HttpMethod.Get, $"https://api.github.com/repos/{repository}/releases/latest");
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        request.Headers.UserAgent.ParseAdd("hi-harness-desktop");
        using var response = await (client ?? api).SendAsync(request);
        if (response.StatusCode == HttpStatusCode.NotFound) return new Release("no_release", null);
        response.EnsureSuccessStatusCode();
        if (response.Content.Headers.ContentType?.MediaType != "application/json") throw new InvalidDataException();
        using var doc = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync());
        var release = doc.RootElement;
        var tag = release.GetProperty("tag_name").GetString();
        if (release.GetProperty("draft").GetBoolean() || release.GetProperty("prerelease").GetBoolean() ||
            tag == null || !TagPattern().IsMatch(tag) || !Version.TryParse(tag[1..], out var version) ||
            version.Major > ushort.MaxValue || version.Minor > ushort.MaxValue || version.Build > ushort.MaxValue)
            throw new InvalidDataException();

        var notes = release.TryGetProperty("body", out var body) ? body.GetString() : null;
        if (notes is { Length: > 8000 }) notes = notes[..8000];
        var currentProduct = new Version(current.Major, current.Minor, current.Build);
        if (version < currentProduct) return new Release("up_to_date", version, notes);
        var setup = $"HH-Public-Setup-{version}.";
        var package = $"HH-Public-{version}.";
        // A Windows artifact includes the fourth (package revision) component.
        var matches = release.GetProperty("assets").EnumerateArray()
            .Where(item => item.GetProperty("state").GetString() == "uploaded")
            .Select(item => (Item: item, Name: item.GetProperty("name").GetString() ?? ""))
            .Select(item => (item.Item, item.Name, Revision: Math.Max(Revision(item.Name, setup, package),
                Revision(item.Name, $"hi-harness-Setup-{version}.", $"hi-harness-{version}."))))
            .Where(item => item.Revision >= 0)
            .OrderByDescending(item => item.Revision)
            .ThenByDescending(item => item.Name.EndsWith(".msix", StringComparison.Ordinal))
            .ToArray();
        if (matches.Length == 0)
            return new Release(version == currentProduct ? "up_to_date" : "no_compatible_asset", version, notes);
        var asset = matches[0];
        var packageVersion = new Version(version.Major, version.Minor, version.Build, asset.Revision);
        if (packageVersion <= current) return new Release("up_to_date", packageVersion, notes);
        var url = $"https://github.com/{repository}/releases/download/{tag}/{asset.Name}";
        var size = asset.Item.GetProperty("size").GetInt64();
        var digest = asset.Item.GetProperty("digest").GetString();
        if (asset.Item.GetProperty("browser_download_url").GetString() != url || size <= 0 ||
            size > MaxInstallerBytes || digest == null || !DigestPattern().IsMatch(digest))
            throw new InvalidDataException();
        return new Release("update_available", packageVersion, notes, new Asset(asset.Name, new Uri(url), size, digest[7..].ToLowerInvariant()));
    }

    private static int Revision(string name, string setup, string package)
    {
        const string setupSuffix = "-x64.exe", packageSuffix = "-x64.msix";
        string revision;
        if (name.StartsWith(setup, StringComparison.Ordinal) && name.EndsWith(setupSuffix, StringComparison.Ordinal))
            revision = name[setup.Length..^setupSuffix.Length];
        else if (name.StartsWith(package, StringComparison.Ordinal) && name.EndsWith(packageSuffix, StringComparison.Ordinal))
            revision = name[package.Length..^packageSuffix.Length];
        else return -1;
        return ushort.TryParse(revision, out var value) && revision == value.ToString(System.Globalization.CultureInfo.InvariantCulture)
            ? value : -1;
    }

    internal static string LocalPath(Asset asset, string directory) =>
        Path.Combine(directory, asset.Digest + "-" + asset.Name);

    internal static async Task Verify(string path, Asset asset, CancellationToken cancellationToken = default)
    {
        using var file = File.OpenRead(path);
        if (file.Length != asset.Size ||
            !Convert.ToHexString(await SHA256.HashDataAsync(file, cancellationToken)).Equals(asset.Digest, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException();
    }

    internal static async Task Download(Asset asset, string directory, Action<int> progress, HttpClient? client = null, Action? verifying = null)
    {
        Directory.CreateDirectory(directory);
        var path = LocalPath(asset, directory);
        var temp = Path.Combine(directory, ".download-" + Guid.NewGuid().ToString("N"));
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(30));
        try {
            using (var response = await GetAsset(asset.Url, client ?? assets, timeout.Token))
            using (var input = await response.Content.ReadAsStreamAsync(timeout.Token))
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, true)) {
                if (response.Content.Headers.ContentLength is long length && length != asset.Size) throw new InvalidDataException();
                long received = 0;
                var percent = 0;
                var buffer = new byte[65536];
                int count;
                while ((count = await input.ReadAsync(buffer.AsMemory(), timeout.Token)) > 0) {
                    received += count;
                    if (received > asset.Size) throw new InvalidDataException();
                    await output.WriteAsync(buffer.AsMemory(0, count), timeout.Token);
                    if (received * 100 / asset.Size > percent) progress(percent = (int)(received * 100 / asset.Size));
                }
            }
            verifying?.Invoke();
            await Verify(temp, asset, timeout.Token);
            File.Move(temp, path, true);
            foreach (var previous in Directory.EnumerateFiles(directory)) {
                var name = Path.GetFileName(previous);
                if (previous == path || !CachedInstallerPattern().IsMatch(name)) continue;
                try { File.Delete(previous); }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) {
                    System.Diagnostics.Trace.TraceWarning("update_installer_cleanup_failed: " + error.GetType().Name);
                }
            }
        } finally {
            File.Delete(temp);
        }
    }

    private static async Task<HttpResponseMessage> GetAsset(Uri url, HttpClient client, CancellationToken cancellationToken)
    {
        for (var redirects = 0; redirects <= 4; redirects++) {
            if (!url.IsAbsoluteUri || url.Scheme != "https" || !url.IsDefaultPort || url.UserInfo.Length != 0 ||
                url.Fragment.Length != 0 || url.Host is not ("github.com" or "release-assets.githubusercontent.com" or "objects.githubusercontent.com"))
                throw new InvalidDataException();
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            request.Headers.UserAgent.ParseAdd("hi-harness-desktop");
            var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
            if (response.StatusCode == HttpStatusCode.OK) return response;
            using (response) {
                if ((int)response.StatusCode is not (301 or 302 or 303 or 307 or 308) ||
                    response.Headers.Location is not { } location) throw new HttpRequestException();
                url = new Uri(url, location);
            }
        }
        throw new HttpRequestException();
    }
}
