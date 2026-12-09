using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using HH.Desktop.Windows;

foreach (var outcome in new[] { "success", "network", "checksum" }) {
    var directory = Path.Combine(args[0], outcome);
    var resources = Directory.CreateDirectory(Path.Combine(directory, "Resources")).FullName;
    File.WriteAllText(Path.Combine(directory, "AppxManifest.xml"),
        "<Package><Identity Publisher='CN=QA' Version='1.0.0.0'/></Package>");
    File.WriteAllText(Path.Combine(resources, "release-config.json"),
        """{"githubReleaseRepository":"hi-harness/hi-harness"}""");
    var bytes = new byte[] { 1, 2, 3 };
    var digest = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    const string name = "hi-harness-1.0.1.0-x64.msix";
    var payload = JsonSerializer.Serialize(new {
        tag_name = "v1.0.1", draft = false, prerelease = false,
        assets = new[] { new { name, state = "uploaded", size = bytes.Length,
            digest = "sha256:" + digest,
            browser_download_url = "https://github.com/hi-harness/hi-harness/releases/download/v1.0.1/" + name } }
    });
    using var feed = new HttpClient(new Feed(payload));
    var asset = new PendingAsset();
    using var download = new HttpClient(asset);
    var updater = new WindowsUpdate(feed, download);
    await updater.Status(resources, true, directory);
    var oldPage = new List<JsonElement>();
    var currentPage = oldPage;
    var downloading = updater.DownloadUpdate(status => currentPage.Add(JsonSerializer.Deserialize<JsonElement>(status)));
    await asset.Requested.Task.WaitAsync(TimeSpan.FromSeconds(5));
    if (!oldPage.Last().GetProperty("busy").GetBoolean()) throw new Exception("Missing initial progress");

    // The native download survives replacement of the page receiving status events.
    currentPage = new List<JsonElement>();
    var snapshot = JsonSerializer.Deserialize<JsonElement>(await updater.Status(resources, false, directory));
    if (!snapshot.GetProperty("busy").GetBoolean()) throw new Exception("Reload snapshot lost active download");
    var oldCount = oldPage.Count;
    if (outcome == "network") asset.Response.SetException(new HttpRequestException("Fixture failure"));
    else asset.Response.SetResult(new HttpResponseMessage(HttpStatusCode.OK) {
        Content = new ByteArrayContent(outcome == "checksum" ? new byte[] { 3, 2, 1 } : bytes)
    });
    try {
        await downloading;
        if (outcome != "success") throw new Exception("Expected download failure");
    } catch (Exception error) when (
        outcome == "network" && error is HttpRequestException ||
        outcome == "checksum" && error is InvalidDataException) { }
    var final = currentPage.Last();
    if (final.GetProperty("busy").GetBoolean() || final.GetProperty("phase").ValueKind != JsonValueKind.Null ||
        final.GetProperty("downloadPercent").ValueKind != JsonValueKind.Null ||
        final.GetProperty("downloaded").GetBoolean() != (outcome == "success") || oldPage.Count != oldCount)
        throw new Exception("Replacement page did not receive the final download state: " + outcome);
    if (Directory.GetFiles(Path.Combine(directory, "desktop-update"), ".download-*").Length != 0)
        throw new Exception("Partial download retained");
}
Console.WriteLine("Download status recovery passed: success, network failure, checksum failure.");

sealed class Feed(string payload) : HttpMessageHandler {
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token) =>
        Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) {
            Content = new StringContent(payload, System.Text.Encoding.UTF8, "application/json")
        });
}
sealed class PendingAsset : HttpMessageHandler {
    internal readonly TaskCompletionSource Requested = new(TaskCreationOptions.RunContinuationsAsynchronously);
    internal readonly TaskCompletionSource<HttpResponseMessage> Response = new(TaskCreationOptions.RunContinuationsAsynchronously);
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token) {
        Requested.SetResult();
        return Response.Task.WaitAsync(token);
    }
}
