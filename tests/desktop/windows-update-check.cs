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

sealed class FixtureFeed : HttpMessageHandler {
    public string Url = "https://updates.example.test/hh.appinstaller";
    public string Body = "";
    public int Requests;
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage message, CancellationToken token) {
        if (message.RequestUri?.AbsoluteUri != Url) throw new Exception("Unexpected source");
        Requests++;
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Body) });
    }
}
