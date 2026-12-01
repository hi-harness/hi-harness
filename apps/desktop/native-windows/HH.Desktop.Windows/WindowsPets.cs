using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using Microsoft.Win32;

namespace HH.Desktop.Windows;

internal sealed class WindowsPets : IDisposable
{
    private sealed record Preferences(string? Desired = null, double Scale = 1, bool LabelAutoHide = false,
        DateTimeOffset? MutedUntil = null, string[]? ReadResults = null);
    private readonly InstalledRuntime? runtime;
    private readonly string data;
    private readonly DesktopWindow owner;
    private readonly PetAppearance bundled;
    private readonly SemaphoreSlim serial = new(1);
    private readonly DispatcherTimer refresh = new() { Interval = TimeSpan.FromSeconds(30) };
    private readonly DispatcherTimer devAttention = new() { Interval = TimeSpan.FromSeconds(2) };
    private bool readingAttention;
    private CancellationTokenSource scope = new();
    private Preferences preferences = new();
    private string? identity, file;
    private JsonElement? catalog;
    private string revision = Guid.NewGuid().ToString("N");
    private bool disposed;
    internal PetAppearance Appearance { get; private set; }
    internal double Scale => preferences.Scale;
    internal bool LabelAutoHide => preferences.LabelAutoHide;
    internal string? Identity => identity;
    internal bool IsMuted => preferences.MutedUntil > DateTimeOffset.UtcNow;
    internal void SetMuted(bool muted) =>
        Save(preferences with { MutedUntil = muted ? DateTimeOffset.UtcNow.AddHours(1) : null });
    internal bool IsResultRead(JsonElement item) =>
        !item.GetProperty("requiresAction").GetBoolean() &&
        preferences.ReadResults?.Contains(Field(item, "key"), StringComparer.Ordinal) == true;
    internal bool MarkResultsRead(IEnumerable<JsonElement> items)
    {
        if (identity == null) return false;
        var unread = items.Where(item => !item.GetProperty("requiresAction").GetBoolean() && !IsResultRead(item))
            .Select(item => Field(item, "key")).ToArray();
        if (unread.Length == 0) return false;
        try {
            Save(preferences with { ReadResults = [.. preferences.ReadResults ?? [], .. unread] });
            return true;
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException) {
            Console.Error.WriteLine("pet_mark_read: " + error.GetType().Name);
            return false;
        }
    }
    internal event Action? Changed;
    internal event Action<string>? SelectionChanged;
    internal event Action<JsonElement?>? DevAttention;

    internal WindowsPets(InstalledRuntime? runtime, DesktopWindow owner, string data, string assets)
    {
        this.runtime = runtime;
        this.owner = owner;
        this.data = data;
        Appearance = bundled = PetAppearance.Bundled(assets);
        if (runtime != null) runtime.ScopeChanged += Reset;
        else {
            devAttention.Tick += (_, _) => RefreshDevAttention();
            devAttention.Start();
        }
        refresh.Tick += (_, _) => Refresh();
        refresh.Start();
        if (runtime != null) Refresh();
    }

    internal void DevIdentity(string? requested)
    {
        if (runtime == null && (requested == null || requested != identity)) Reset(false);
    }

    private async Task<byte[]> Read(string path, string? expected, int limit, CancellationToken token)
    {
        var address = new Uri(runtime == null ? owner.PetOrigin : InstalledRuntime.Backend, path);
        using var request = new HttpRequestMessage(HttpMethod.Get, address);
        if (expected != null) request.Headers.Add("x-hh-identity", expected);
        if (runtime != null) request.Headers.TryAddWithoutValidation("Cookie", runtime.Cookies.GetCookieHeader(address));
        using var response = runtime != null
            ? await runtime.Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token)
            : await owner.SendDevRequest(request, token);
        response.EnsureSuccessStatusCode();
        using var input = await response.Content.ReadAsStreamAsync(token);
        using var output = new MemoryStream();
        var buffer = new byte[8192];
        int count;
        while ((count = await input.ReadAsync(buffer, token)) > 0)
        {
            if (output.Length + count > limit) throw new InvalidDataException("pet_response_too_large");
            output.Write(buffer, 0, count);
        }
        return output.ToArray();
    }

    private async Task<JsonElement> Request(string path, string? expected, CancellationToken token) =>
        runtime != null ? await runtime.Request(path, expected, null, token) :
            JsonSerializer.Deserialize<JsonElement>(await Read(path, expected, 4 * 1024 * 1024, token));

    private void Reset(bool disconnected)
    {
        if (!disconnected) StartupPetCache.Save(data, null);
        scope.Cancel();
        scope.Dispose();
        scope = new();
        identity = file = null;
        catalog = null;
        preferences = new();
        revision = Guid.NewGuid().ToString("N");
        Appearance = bundled;
        DevAttention?.Invoke(null);
        Changed?.Invoke();
        if (!disposed) owner.Dispatcher.BeginInvoke(Refresh);
    }

    private async Task<bool> Bind(string? requested, CancellationToken token)
    {
        if (identity == null)
        {
            var result = await Request("/hh-account/session", null, token);
            token.ThrowIfCancellationRequested();
            var session = result.GetProperty("session");
            if (session.ValueKind == JsonValueKind.Null) return false;
            var account = session.GetProperty("account");
            var scopeParts = new[] { account.GetProperty("tenantId").GetString(),
                account.GetProperty("accountId").GetString(), session.GetProperty("agent").GetProperty("agentId").GetString() };
            var key = Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(
                new[] { result.GetProperty("serviceId").GetString() }.Concat(scopeParts))));
            var path = Path.Combine(data, "pet-" + key + ".json");
            preferences = File.Exists(path) ? JsonSerializer.Deserialize<Preferences>(File.ReadAllBytes(path))
                ?? throw new InvalidDataException("invalid_pet_preferences") : new();
            if (runtime == null && !File.Exists(path))
            {
                var legacyKey = Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(scopeParts)));
                var legacy = Path.Combine(data, "pet-selection-" + legacyKey + ".json");
                if (File.Exists(legacy))
                {
                    using var saved = JsonDocument.Parse(File.ReadAllBytes(legacy));
                    preferences = new(Desired: Field(saved.RootElement, "Id"));
                }
            }
            file = path;
            identity = result.GetProperty("revision").GetString();
            Changed?.Invoke();
        }
        if (requested != null && identity != requested) throw new InvalidOperationException("identity_changed");
        return true;
    }

    private void Save(Preferences next)
    {
        File.WriteAllBytes(file + ".tmp", JsonSerializer.SerializeToUtf8Bytes(next));
        File.Move(file + ".tmp", file!, true);
        preferences = next;
    }

    private static string Field(JsonElement value, string key) => value.GetProperty(key).GetString()!;
    private JsonElement Find(string? id) => catalog!.Value.GetProperty("items").EnumerateArray()
        .FirstOrDefault(item => Field(item, "id") == id && Field(item, "status") == "available");

    private async Task SetAppearance(JsonElement item, bool select, CancellationToken token)
    {
        var next = bundled;
        if (item.ValueKind == JsonValueKind.Object)
        {
            var digest = Field(item, "contentDigest");
            if (digest == Field(Appearance.Item, "contentDigest") && Field(item, "id") == Field(Appearance.Item, "id")) next = Appearance;
            else if (digest != Field(bundled.Item, "contentDigest") || Field(item, "id") != Field(bundled.Item, "id"))
                next = await PetAppearance.Load(runtime?.Resources, item, (path, signal) =>
                    Read($"/hh-pets/{identity}/{Field(item, "id")}/{Field(item, "version")}/{digest}/{path}",
                        identity, 20 * 1024 * 1024, signal), token);
        }
        token.ThrowIfCancellationRequested();
        if (select && runtime == null)
        {
            var status = await Request("/hh-account/session", null, token);
            if (Field(status, "revision") != identity) throw new OperationCanceledException();
            token.ThrowIfCancellationRequested();
        }
        if (select) Save(preferences with { Desired = Field(item, "id") });
        if (next == bundled) StartupPetCache.Save(data, null);
        if (next == Appearance) return;
        if (next != bundled) StartupPetCache.Save(data, next);
        Appearance = next;
        revision = Guid.NewGuid().ToString("N");
        Changed?.Invoke();
        SelectionChanged?.Invoke(identity!);
    }

    private async Task Reconcile(CancellationToken token)
    {
        var next = await Request("/hh-api/v1/pets?petApiVersion=1", identity, token);
        token.ThrowIfCancellationRequested();
        catalog = next;
        var item = Find(preferences.Desired);
        if (item.ValueKind == JsonValueKind.Undefined) item = Find(next.GetProperty("defaultPetId").GetString());
        await SetAppearance(item, false, token);
    }

    private async void Refresh()
    {
        if (disposed || (runtime == null && owner.PetCore == null) || !serial.Wait(0)) return;
        var token = scope.Token;
        try { if (await Bind(null, token)) await Reconcile(token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { Console.Error.WriteLine("pet_refresh: " + error.GetType().Name); }
        finally { serial.Release(); }
    }

    private async void RefreshDevAttention()
    {
        if (disposed || readingAttention || identity == null || !owner.PetVisible || owner.PetCore == null) return;
        readingAttention = true;
        var token = scope.Token;
        using var request = CancellationTokenSource.CreateLinkedTokenSource(token);
        request.CancelAfter(TimeSpan.FromSeconds(8));
        try {
            var snapshot = await Request("/windows-host/attention", identity, request.Token);
            request.Token.ThrowIfCancellationRequested();
            DevAttention?.Invoke(snapshot);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (HttpRequestException error) when (error.StatusCode is System.Net.HttpStatusCode.Unauthorized
            or System.Net.HttpStatusCode.Conflict) { Reset(false); }
        catch (HttpRequestException) { DevAttention?.Invoke(null); }
        catch (OperationCanceledException) when (request.IsCancellationRequested) { DevAttention?.Invoke(null); }
        catch (Exception error) when (error is JsonException or InvalidDataException) {
            DevAttention?.Invoke(null);
            Console.Error.WriteLine("pet_attention: " + error.GetType().Name);
        }
        finally { readingAttention = false; }
    }

    internal async Task<string?> Handle(string input)
    {
        using var json = JsonDocument.Parse(input);
        var args = json.RootElement;
        var requested = Field(args, "identity") ?? throw new InvalidDataException();
        var token = scope.Token;
        // WebView2 must return from its message callback before opening a modal file dialog.
        if (Field(args, "method") is "petChooseArchive" or "petExport")
            await Dispatcher.Yield(DispatcherPriority.Background);
        await serial.WaitAsync(token);
        try
        {
            if (!await Bind(requested, token)) throw new InvalidOperationException("signed_out");
            switch (Field(args, "method"))
            {
                case "petState":
                    if (catalog == null || args.GetProperty("refresh").GetBoolean()) await Reconcile(token);
                    return JsonSerializer.Serialize(new { catalog, currentPetId = Field(Appearance.Item, "id"),
                        currentContentDigest = Field(Appearance.Item, "contentDigest"), desiredPetId = preferences.Desired,
                        selectionRevision = revision, notice = "", scale = Scale, labelAutoHide = LabelAutoHide });
                case "petSelect":
                    await Reconcile(token);
                    var item = Find(Field(args, "id"));
                    if (Field(args, "expectedSelectionRevision") != revision || item.ValueKind != JsonValueKind.Object ||
                        Field(item, "contentDigest") != Field(args, "contentDigest") || Field(item, "version") != Field(args, "version"))
                        throw new InvalidOperationException("pet_changed");
                    await SetAppearance(item, true, token);
                    break;
                case "petScale":
                    var scale = args.GetProperty("scale").GetDouble();
                    if (!double.IsFinite(scale) || scale < 0.25 || scale > 5) throw new InvalidDataException();
                    Save(preferences with { Scale = Math.Round(scale, 2) });
                    Changed?.Invoke();
                    break;
                case "petLabelAutoHide":
                    Save(preferences with { LabelAutoHide = args.GetProperty("enabled").GetBoolean() });
                    Changed?.Invoke();
                    break;
                case "petChooseArchive":
                    var open = new OpenFileDialog { Filter = "ZIP (*.zip)|*.zip" };
                    if (open.ShowDialog(owner) != true) return null;
                    token.ThrowIfCancellationRequested();
                    using (var source = open.OpenFile())
                    {
                        if (source.Length > 9 * 1024 * 1024) throw new InvalidDataException();
                        var bytes = new byte[checked((int)source.Length)];
                        await source.ReadExactlyAsync(bytes, token);
                        token.ThrowIfCancellationRequested();
                        return JsonSerializer.Serialize(Convert.ToBase64String(bytes));
                    }
                case "petExport" when runtime != null:
                {
                    await Reconcile(token);
                    var export = Find(Field(args, "id"));
                    if (export.ValueKind != JsonValueKind.Object || Field(export, "contentDigest") != Field(args, "contentDigest"))
                        throw new InvalidOperationException("pet_changed");
                    var address = new Uri(InstalledRuntime.Backend, $"/hh-pet-archive/{Field(export, "id")}/export");
                    using var request = new HttpRequestMessage(HttpMethod.Post, address);
                    request.Headers.TryAddWithoutValidation("Cookie", runtime.Cookies.GetCookieHeader(address));
                    request.Headers.Add("x-hh-identity", identity);
                    request.Content = new ByteArrayContent(JsonSerializer.SerializeToUtf8Bytes(new { contentDigest = Field(export, "contentDigest") }));
                    request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
                    using var response = await runtime.Http.SendAsync(request, token);
                    response.EnsureSuccessStatusCode();
                    var archive = await response.Content.ReadAsByteArrayAsync(token);
                    token.ThrowIfCancellationRequested();
                    var save = new SaveFileDialog { Filter = "ZIP (*.zip)|*.zip", DefaultExt = ".zip",
                        FileName = Field(export, "id") + ".zip" };
                    if (save.ShowDialog(owner) != true) return null;
                    token.ThrowIfCancellationRequested();
                    var temp = Path.Combine(Path.GetDirectoryName(save.FileName)!, Path.GetRandomFileName());
                    try
                    {
                        await File.WriteAllBytesAsync(temp, archive, token);
                        token.ThrowIfCancellationRequested();
                        File.Move(temp, save.FileName, true);
                    }
                    finally { File.Delete(temp); }
                    break;
                }
                default: throw new InvalidDataException("unknown_pet_action");
            }
            return null;
        }
        finally { serial.Release(); }
    }

    public void Dispose()
    {
        disposed = true;
        refresh.Stop();
        devAttention.Stop();
        if (runtime != null) runtime.ScopeChanged -= Reset;
        scope.Cancel();
        scope.Dispose();
    }
}
