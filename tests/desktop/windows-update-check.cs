using System.Net;
using System.Text.Json;
using HH.Desktop.Windows;

var resources = Directory.CreateDirectory(Path.Combine(args[0], "Resources")).FullName;
const string identity = "Name='HH.Desktop.Fixture' Publisher='CN=QA' ProcessorArchitecture='x64'";
File.WriteAllText(Path.Combine(args[0], "AppxManifest.xml"), $"<Package><Identity {identity} Version='1.0.54.10'/></Package>");
var config = Path.Combine(resources, "release-config.json");
File.WriteAllText(config, "{}");
var feed = new FixtureFeed();
using var client = new HttpClient(feed);
var update = new WindowsUpdate(client);
async Task<JsonElement> Snapshot(bool check) => JsonSerializer.Deserialize<JsonElement>(await update.Status(resources, check));
if ((await Snapshot(true)).GetProperty("supported").GetBoolean() || feed.Requests != 0) throw new Exception("Missing feed");
File.WriteAllText(config, """{"manifestURL":"https://updates.example.test/macos/latest"}""");
if ((await Snapshot(true)).GetProperty("supported").GetBoolean() || feed.Requests != 0) throw new Exception("Unexpected macOS feed");
File.WriteAllText(config, """{"windowsAppInstallerURL":"https://updates.example.test/hh.appinstaller"}""");
if ((await Snapshot(false)).GetProperty("packageVersion").GetString() != "1.0.54.10" || feed.Requests != 0)
    throw new Exception("Reading the installed version must be offline");

string Release(string version, string id = identity, string uri = "https://updates.example.test/hh.msix") =>
    $"<AppInstaller xmlns='http://schemas.microsoft.com/appx/appinstaller/2018'><MainPackage {id} Version='{version}' Uri='{uri}'/></AppInstaller>";
foreach (var (version, expected) in new[] { ("1.0.54.9", "up_to_date"), ("1.0.54.10", "up_to_date"), ("1.0.54.11", "update_available") }) {
    feed.Body = Release(version);
    var result = (await Snapshot(true)).GetProperty("result");
    if (result.GetProperty("state").GetString() != expected || result.GetProperty("latestVersion").GetString() != version)
        throw new Exception(version);
    if ((update.Download != null) != (expected == "update_available")) throw new Exception("MSIX target state");
}
foreach (var xml in new[] { Release("1.0.55.0", identity.Replace("x64", "arm64")), Release("1.0.55.0", identity.Replace("CN=QA", "CN=Other")),
    Release("1.0.55.0", identity.Replace("Desktop.Fixture", "Other")), Release("1.0.55"),
    Release("1.0.70000.0"), Release("1.0.55.0", uri: "file:///C:/hh.msix"),
    Release("1.0.55.0", uri: "https://example.test/hh.dmg"), "<html/>" }) {
    feed.Body = xml;
    try { await Snapshot(true); throw new Exception("Accepted mismatched release"); } catch (InvalidDataException) { }
    if (update.Download != null) throw new Exception("Kept stale download");
}

File.WriteAllText(config, """{"windowsAppInstallerURL":"https://updates.example.test/hh.appinstaller","windowsReleaseURL":"https://updates.example.test/windows/latest"}""");
feed.Url = "https://updates.example.test/windows/latest";
const string installer = "https://downloads.example.test/HH-Fixture-Setup-1.0.54.11-x64.exe";
string Exe(string version = "1.0.54.11", string url = installer, string name = "HH.Desktop.Fixture", string publisher = "CN=QA", string architecture = "x64") =>
    JsonSerializer.Serialize(new { release = new { version, url, name, publisher, architecture, notes = "QA release" } });
foreach (var (version, expected) in new[] { ("1.0.54.9", "up_to_date"), ("1.0.54.10", "up_to_date"), ("1.0.54.11", "update_available") }) {
    feed.Body = Exe(version);
    var result = (await Snapshot(true)).GetProperty("result");
    if (result.GetProperty("state").GetString() != expected || result.GetProperty("latestVersion").GetString() != version ||
        result.GetProperty("notes").GetString() != "QA release" || update.Download?.AbsoluteUri != (expected == "update_available" ? installer : null))
        throw new Exception("Wrong EXE release " + version);
}
feed.Body = """{"release":null}""";
if ((await Snapshot(true)).GetProperty("result").GetProperty("state").GetString() != "no_release" || update.Download != null)
    throw new Exception("Empty EXE channel");
foreach (var body in new[] { Exe(name: "HH.Other"), Exe(publisher: "CN=Other"), Exe(architecture: "arm64"),
    Exe("1.0.55"), Exe("1.0.99999.0"), Exe(url: "https://example.test/HH.dmg"), Exe(url: "https://example.test/HH.msix"),
    Exe(url: "file:///C:/HH.exe"), Exe(url: "https://user@example.test/HH.exe"), """{"release":{"version":"1.0.55.0","url":"https://example.test/HH.exe"}}""",
    """{"release":{"version":"0.1.7","tag":"fixture-v0.1.7","url":"https://example.test/HH-arm64.dmg"}}""", "<html/>" }) {
    feed.Body = Exe();
    await Snapshot(true);
    feed.Body = body;
    try { await Snapshot(true); throw new Exception("Accepted invalid EXE release"); }
    catch (Exception ex) when (ex is InvalidDataException or JsonException or KeyNotFoundException) { }
    if (update.Download != null) throw new Exception("Kept stale EXE after invalid response");
}

const string repository = "hi-harness/hi-harness";
const string tag = "v1.0.54";
const string windowsAsset = "hi-harness-1.0.54.11-x64.msix";
const string githubUrl = $"https://github.com/{repository}/releases/download/{tag}/{windowsAsset}";
var bytes = new byte[] { 1, 2, 3 };
var digest = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes)).ToLowerInvariant();
object Asset(string name, string url, string hash) => new {
    name, state = "uploaded", browser_download_url = url, size = bytes.Length, digest = "sha256:" + hash
};
string GitHubRelease(object[] assets, string version = tag, bool prerelease = false) =>
    JsonSerializer.Serialize(new { tag_name = version, draft = false, prerelease, body = "GitHub release", assets });
File.WriteAllText(config, JsonSerializer.Serialize(new { githubReleaseRepository = repository }));
feed.Url = $"https://api.github.com/repos/{repository}/releases/latest";
feed.MediaType = "application/json";
var gitHubUpdate = new WindowsUpdate(client);
async Task<JsonElement> GitHubSnapshot(bool check) => JsonSerializer.Deserialize<JsonElement>(
    await gitHubUpdate.Status(resources, check, args[0]));
var initial = await GitHubSnapshot(false);
if (initial.GetProperty("provider").GetString() != "github" || initial.GetProperty("downloaded").GetBoolean())
    throw new Exception("GitHub startup snapshot");
feed.Body = GitHubRelease([Asset(windowsAsset, githubUrl, digest)]);
var available = await GitHubSnapshot(true);
if (available.GetProperty("result").GetProperty("latestVersion").GetString() != "1.0.54.11" ||
    available.GetProperty("result").GetProperty("state").GetString() != "update_available" ||
    available.GetProperty("downloaded").GetBoolean())
    throw new Exception("GitHub check did not discover the installer's fourth version component");
var release = await new GitHubReleaseUpdate(repository).Check(new Version(1, 0, 54, 10), client);
var githubInstaller = release.Installer ?? throw new Exception("No verified metadata");
using var download = new HttpClient(new FixtureAsset(bytes));
var downloadDirectory = Path.Combine(args[0], "desktop-update");
var progress = new List<int>();
await GitHubReleaseUpdate.Download(githubInstaller, downloadDirectory, progress.Add, download);
if (progress.LastOrDefault() != 100 || !(await GitHubSnapshot(false)).GetProperty("downloaded").GetBoolean())
    throw new Exception("Verified installer's cache is missing");
var oldInstaller = Path.Combine(downloadDirectory, new string('a', 64) + "-HH-Public-1.0.53.0-x64.msix");
var unrelated = Path.Combine(downloadDirectory, "keep.txt");
File.WriteAllText(oldInstaller, "old");
File.WriteAllText(unrelated, "user file");
await GitHubReleaseUpdate.Download(githubInstaller, downloadDirectory, _ => { }, download);
if (File.Exists(oldInstaller) || !File.Exists(unrelated)) throw new Exception("Installer cleanup ownership");
File.Delete(unrelated);
var invalidAsset = githubInstaller with { Digest = new string('0', 64) };
try {
    await GitHubReleaseUpdate.Download(invalidAsset, downloadDirectory, _ => { }, download);
    throw new Exception("Bad SHA-256 accepted");
} catch (InvalidDataException) { }
if (Directory.GetFiles(downloadDirectory).Length != 1)
    throw new Exception("Bad download left a partial file");
foreach (var name in new[] { windowsAsset, "hi-harness-Setup-1.0.54.11-x64.exe", "HH-Public-Setup-1.0.54.11-x64.exe" }) {
    var url = $"https://github.com/{repository}/releases/download/{tag}/{name}";
    feed.Body = GitHubRelease([Asset(name, url, digest)]);
    await GitHubSnapshot(true);
    var unsigned = githubInstaller with { Name = name, Url = new Uri(url) };
    await GitHubReleaseUpdate.Download(unsigned, downloadDirectory, _ => { }, download);
    try { await gitHubUpdate.OpenUpdate(); throw new Exception("Matching digest bypassed signature verification"); }
    catch (InvalidDataException) { }
    if (File.Exists(GitHubReleaseUpdate.LocalPath(unsigned, downloadDirectory)))
        throw new Exception("Rejected installer was kept");
}
// A trusted Microsoft signature with a matching release digest must still fail the QA publisher check.
bytes = File.ReadAllBytes(Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"));
digest = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes)).ToLowerInvariant();
var wrongPublisher = githubInstaller with {
    Name = "hi-harness-Setup-1.0.54.11-x64.exe", Size = bytes.Length, Digest = digest
};
var wrongPublisherUrl = $"https://github.com/{repository}/releases/download/{tag}/{wrongPublisher.Name}";
feed.Body = GitHubRelease([Asset(wrongPublisher.Name, wrongPublisherUrl, digest)]);
await GitHubSnapshot(true);
File.WriteAllBytes(GitHubReleaseUpdate.LocalPath(wrongPublisher, downloadDirectory), bytes);
try { await gitHubUpdate.OpenUpdate(); throw new Exception("Matching digest bypassed publisher verification"); }
catch (InvalidDataException) { }
feed.Body = GitHubRelease([Asset("HH-Public-Setup-1.0.55.0-x64-TEST.zip", "", digest)], "v1.0.55");
if ((await GitHubSnapshot(true)).GetProperty("result").GetProperty("state").GetString() != "no_compatible_asset")
    throw new Exception("Test artifact must not be offered as an update");

sealed class FixtureFeed : HttpMessageHandler {
    public string Url = "https://updates.example.test/hh.appinstaller";
    public string Body = "";
    public string MediaType = "text/plain";
    public int Requests;
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage message, CancellationToken token) {
        if (message.RequestUri?.AbsoluteUri != Url) throw new Exception("Unexpected source");
        Requests++;
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Body, System.Text.Encoding.UTF8, MediaType) });
    }
}


sealed class FixtureAsset(byte[] data) : HttpMessageHandler {
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage message, CancellationToken token) {
        if (message.RequestUri?.Host == "github.com") {
            var redirect = new HttpResponseMessage(HttpStatusCode.Redirect);
            redirect.Headers.Location = new Uri("https://release-assets.githubusercontent.com/signed-file");
            return Task.FromResult(redirect);
        }
        if (message.RequestUri?.Host != "release-assets.githubusercontent.com")
            throw new Exception("Unexpected download host");
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(data) });
    }
}
