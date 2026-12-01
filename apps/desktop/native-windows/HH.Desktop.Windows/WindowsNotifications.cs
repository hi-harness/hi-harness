using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using Windows.ApplicationModel;
using Windows.UI.Notifications;
using Windows.UI.Notifications.Management;

namespace HH.Desktop.Windows;

// The permission and app selection are independent. Only the signed-in owner can
// deliver through the private pipe, which checks its revision again at the gateway.
internal sealed class WindowsNotifications : IDisposable
{
    private sealed record Source(string Name, DateTimeOffset Since);
    private sealed record Preview(string id, string appId, string appName, string timestamp, string title, string subtitle, string text);
    private sealed record Ledger(Dictionary<string, Source> Apps, Dictionary<string, Preview> Pending, HashSet<string> Seen);
    private readonly InstalledRuntime runtime;
    private readonly Dispatcher dispatcher;
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(5) };
    private readonly SemaphoreSlim serial = new(1);
    private CancellationTokenSource epoch = new();
    private UserNotificationListener? listener;
    private int scheduled;
    private bool subscribed, disposed, configuring, connected;
    private string? revision, file, toastGroup;
    private readonly DesktopWindow owner;
    private HashSet<string>? processed;
    private DateTimeOffset nextPresence;
    private string? contextRevision, conversation, task;
    internal void ClearContext() { contextRevision = conversation = task = null; nextPresence = default; }
    internal void SetContext(JsonElement obj) {
        string? Read(string field) => obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(field, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        var identity = Read("identity");
        if (identity == null || (revision != null && identity != revision)) return;
        if (contextRevision != identity) ClearContext();
        contextRevision = identity;
        if (Read("method") == "companionContext") conversation = Read("conversationId") is {Length: >0 and <=160} id ? id : null;
        if (Read("method") == "companionTaskContext") task = Read("taskId") is {Length: >0 and <=256} tid ? tid : null;
        nextPresence = default;
    }
    internal bool ToastEnabled => file != null && File.Exists(file + ".toast");
    internal void SetToastEnabled(bool enabled)
    {
        if (file == null) return;
        if (enabled) File.WriteAllText(file + ".toast", "");
        else File.Delete(file + ".toast");
    }
    private Ledger ledger = Empty();
    private DateTimeOffset since = DateTimeOffset.UtcNow;
    private readonly string device;
    internal string Phase { get; private set; } = "offline";
    internal int SourceCount => ledger.Apps.Count;
    internal string? Revision => revision;
    internal event Action<JsonElement?>? Attention;
    private static Ledger Empty() => new(new(), new(), new());
    private static string Hash(object value) => Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(value)));

    internal WindowsNotifications(InstalledRuntime runtime, DesktopWindow owner)
    {
        this.runtime = runtime;
        this.owner = owner;
        dispatcher = owner.Dispatcher;
        using var config = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(runtime.Data, "ingestion.json")));
        device = config.RootElement.GetProperty("windows").GetProperty("deviceId").GetString()!;
        runtime.ScopeChanged += Reset;
        timer.Tick += (_, _) => Tick();
        timer.Start();
        Tick();
    }

    private void Reset(bool disconnected)
    {
        try
        {
            if (disconnected && ledger.Pending.Count > 0)
            {
                ledger.Pending.Clear();
                Save();
            }
        }
        finally { ResetScope(true); }
    }

    private void ResetScope(bool refresh)
    {
        epoch.Cancel();
        epoch.Dispose();
        epoch = new();
        if (toastGroup != null && ToastEnabled) {
            try { ToastNotificationManager.History.RemoveGroup(toastGroup); }
            catch (System.Runtime.InteropServices.COMException) { Console.Error.WriteLine("toast_history_unavailable"); }
        }
        revision = file = toastGroup = null;
        connected = false;
        processed = null;
        ClearContext();
        ledger = Empty();
        since = DateTimeOffset.UtcNow;
        Phase = "offline";
        Attention?.Invoke(null);
        Unsubscribe();
        if (refresh && !disposed) dispatcher.BeginInvoke(Tick);
    }

    private async Task Bind(CancellationToken token)
    {
        if (revision != null) return;
        var result = await runtime.Request("/hh-account/session", null, null, token);
        token.ThrowIfCancellationRequested();
        if (result.GetProperty("session").ValueKind != JsonValueKind.Object) return;
        var session = result.GetProperty("session");
        var account = session.GetProperty("account");
        var key = Hash(new[] { result.GetProperty("serviceId").GetString(), account.GetProperty("tenantId").GetString(),
            account.GetProperty("accountId").GetString(), session.GetProperty("agent").GetProperty("agentId").GetString(), device, "windows-local" });
        var path = Path.Combine(runtime.Data, "notifications-" + key + ".dpapi");
        var state = File.Exists(path) ? JsonSerializer.Deserialize<Ledger>(ProtectedData.Unprotect(File.ReadAllBytes(path),
            null, DataProtectionScope.CurrentUser)) ?? throw new InvalidDataException() : Empty();
        ledger = state;
        file = path;
        toastGroup = key[..16];
        revision = result.GetProperty("revision").GetString();
    }

    private void Save()
    {
        if (file == null) throw new InvalidOperationException();
        var bytes = ProtectedData.Protect(JsonSerializer.SerializeToUtf8Bytes(ledger), null, DataProtectionScope.CurrentUser);
        File.WriteAllBytes(file + ".tmp", bytes);
        File.Move(file + ".tmp", file, true);
    }

    private UserNotificationListener Listener => listener ??= UserNotificationListener.Current;
    private void Changed(UserNotificationListener sender, UserNotificationChangedEventArgs args)
    {
        if (Interlocked.Exchange(ref scheduled, 1) == 0)
            dispatcher.BeginInvoke(() => { Interlocked.Exchange(ref scheduled, 0); Tick(); });
    }
    private void Unsubscribe()
    {
        if (subscribed) { listener!.NotificationChanged -= Changed; subscribed = false; }
    }

    private static bool IsConnected(JsonElement catalog) => catalog.EnumerateArray().Any(c =>
        c.GetProperty("connectionId").GetString() == "windows-local" && c.GetProperty("state").GetString() == "connected");

    private async void Tick()
    {
        if (disposed || !serial.Wait(0)) return;
        var token = epoch.Token;
        try
        {
            await Bind(token);
            if (revision == null) return;
            await Task.WhenAll(SyncCapture(token), SyncAttention(token));
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (HttpRequestException error) when (error.StatusCode is System.Net.HttpStatusCode.Unauthorized
            or System.Net.HttpStatusCode.Conflict or System.Net.HttpStatusCode.Forbidden) { ResetScope(false); }
        catch (Exception error) { Phase = "offline"; Console.Error.WriteLine("notification_sync: " + error.GetType().Name); }
        finally { serial.Release(); }
    }

    private async Task SyncAttention(CancellationToken token)
    {
        try
        {
            // Keep the pet state current while React is unloaded.
            if (DateTimeOffset.UtcNow >= nextPresence) {
                var now = DateTimeOffset.UtcNow;
                var presence = new Dictionary<string,object> { ["deviceId"] = device, ["observedAt"] = now.ToUnixTimeMilliseconds(),
                    ["foreground"] = owner.IsMainForeground, ["active"] = UserActive() };
                if (owner.IsMainForeground && contextRevision == revision) {
                    if (conversation != null) presence["conversationId"] = conversation;
                    if (task != null) presence["taskId"] = task;
                }
                try { await runtime.Request("/windows-host/outputs/presence", revision, presence, token); }
                catch (HttpRequestException ex) when (ex.StatusCode == System.Net.HttpStatusCode.ServiceUnavailable) {
                    // Attention also works with runtimes that have no output service.
                }
                nextPresence = now.AddSeconds(15);
            }
            var snapshot = await runtime.Request("/windows-host/attention", revision, null, token);
            token.ThrowIfCancellationRequested();
            Attention?.Invoke(snapshot);
            await Deliver(snapshot, token);
        }
        catch (HttpRequestException error) when (error.StatusCode is not (
            System.Net.HttpStatusCode.Unauthorized or System.Net.HttpStatusCode.Conflict or System.Net.HttpStatusCode.Forbidden))
        {
            Attention?.Invoke(null);
            Console.Error.WriteLine("pet_attention_unavailable");
        }
    }

    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    private struct LastInput { public uint Size, Tick; }
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool GetLastInputInfo(ref LastInput info);
    private static bool UserActive() {
        var info = new LastInput { Size = 8 };
        return GetLastInputInfo(ref info) && unchecked((uint)Environment.TickCount - info.Tick) < 60_000;
    }

    private async Task Deliver(JsonElement snapshot, CancellationToken token)
    {
        var candidates = snapshot.GetProperty("items").EnumerateArray().Where(item =>
            item.TryGetProperty("outputRequestId", out _) && item.TryGetProperty("outputChannels", out var channels)
            && channels.GetArrayLength() > 0).ToArray();
        var live = candidates.Select(item => item.GetProperty("outputRequestId").GetString()!).ToHashSet();
        if (processed == null) { processed = live; return; } // Do not replay old output on startup or sign-in.
        processed.IntersectWith(live);
        var pets = owner.Pets;
        if (pets == null || pets.Identity != revision) return;
        foreach (var item in candidates) {
            if (owner.PetVisible || pets.IsMuted || owner.IsMainForeground || owner.PetReading) { processed.UnionWith(live); return; }
            var id = item.GetProperty("outputRequestId").GetString()!;
            const string channel = "desktop_notification";
            if (processed.Contains(id) || pets.IsResultRead(item) ||
                !item.GetProperty("outputChannels").EnumerateArray().Any(v => v.GetString() == channel)) continue;
            processed.Add(id);
            if (!ToastEnabled || !item.GetProperty("systemNotification").GetBoolean()) continue;
            var notifier = ToastNotificationManager.CreateToastNotifier();
            if (notifier.Setting != NotificationSetting.Enabled) continue;
            var route = "/windows-host/outputs/" + id;
            var claim = await runtime.Request(route + "/claim", revision, new { channelId = channel }, token);
            token.ThrowIfCancellationRequested();
            if (claim.ValueKind != JsonValueKind.Object || !claim.TryGetProperty("deliveryId", out var delivery) || delivery.ValueKind != JsonValueKind.String) continue;
            string state = "failed";
            try {
                if (!owner.PetVisible && !pets.IsMuted && !owner.IsMainForeground && !owner.PetReading &&
                    ToastEnabled && notifier.Setting == NotificationSetting.Enabled) {
                    var xml = new global::Windows.Data.Xml.Dom.XmlDocument();
                    xml.LoadXml($"<toast activationType='protocol' launch='{WindowsLink.Scheme}://chat'><visual><binding template='ToastGeneric'><text>hi harness</text><text/></binding></visual></toast>");
                    xml.GetElementsByTagName("text")[1].InnerText = runtime.Text("pet.result");
                    notifier.Show(new ToastNotification(xml) { Tag = id[..16], Group = toastGroup, ExpirationTime = DateTimeOffset.Now.AddMinutes(2) });
                    state = "accepted";
                }
            } catch (Exception ex) {
                Console.Error.WriteLine("output_present: " + ex.GetType().Name);
                state = "unknown_outcome";
            }
            token.ThrowIfCancellationRequested();
            await runtime.Request(route + "/receipt", revision, new { deliveryId = delivery.GetString(), state }, token);
        }
    }

    private async Task SyncCapture(CancellationToken token)
    {
        var catalog = await runtime.Request("/hh-api/v1/connections/catalog", revision, null, token);
        token.ThrowIfCancellationRequested();
        bool enabled = IsConnected(catalog);
        if (!enabled || Listener.GetAccessStatus() != UserNotificationListenerAccessStatus.Allowed)
        {
            Unsubscribe();
            connected = false;
            Phase = enabled ? "permission" : "offline";
            since = DateTimeOffset.UtcNow;
            if (ledger.Pending.Count != 0) { ledger.Pending.Clear(); Save(); }
        }
        else
        {
            if (!connected) { since = DateTimeOffset.UtcNow; connected = true; }
            Phase = "ready";
            if (ledger.Apps.Count > 0)
            {
                if (!subscribed) { Listener.NotificationChanged += Changed; subscribed = true; }
                await Capture(token);
            }
            else Unsubscribe();
        }
    }

    private async Task Capture(CancellationToken token)
    {
        var all = await Listener.GetNotificationsAsync(NotificationKinds.Toast);
        token.ThrowIfCancellationRequested();
        if (Listener.GetAccessStatus() != UserNotificationListenerAccessStatus.Allowed) return;
        var visible = new HashSet<string>();
        bool dirty = false;
        foreach (var item in all.OrderBy(n => n.CreationTime))
        {
            try
            {
                string app = item.AppInfo.AppUserModelId;
                if (IsSelf(app) || !ledger.Apps.TryGetValue(app, out var source) ||
                    item.CreationTime < since || item.CreationTime < source.Since) continue;
                var lines = item.Notification.Visual.GetBinding(KnownNotificationBindings.ToastGeneric)?.GetTextElements();
                if (lines == null || lines.Count == 0) continue;
                string title = Limit(lines[0].Text, 4096);
                string body = Limit(string.Join("\n", lines.Skip(1).Select(l => l.Text)), 8192);
                var date = item.CreationTime.UtcDateTime.ToString("O");
                var id = Hash(new object[] { device, app, item.Id, date, title, body });
                visible.Add(id);
                if (ledger.Seen.Contains(id) || ledger.Pending.ContainsKey(id) || ledger.Pending.Count >= 256) continue;
                ledger.Pending[id] = new(id, app, source.Name, date, title, "", body);
                dirty = true;
            }
            catch (System.Runtime.InteropServices.COMException) { /* A dismissed toast can disappear during enumeration. */ }
        }
        dirty |= ledger.Seen.RemoveWhere(k => !visible.Contains(k)) > 0;
        if (dirty || ledger.Pending.Count != 0) Save();
        foreach (var item in ledger.Pending.Values.ToArray())
        {
            token.ThrowIfCancellationRequested();
            if (Listener.GetAccessStatus() != UserNotificationListenerAccessStatus.Allowed) break;
            var receipt = await runtime.Request("/windows-host/notifications", revision,
                new { deviceId = device, items = new[] { item } }, token);
            token.ThrowIfCancellationRequested();
            if (receipt.ValueKind != JsonValueKind.Array || receipt.GetArrayLength() != 1 ||
                receipt[0].GetProperty("status").GetString() is not ("persisted" or "duplicate") ||
                string.IsNullOrEmpty(receipt[0].GetProperty("eventId").GetString())) throw new InvalidDataException();
            ledger.Pending.Remove(item.id);
            ledger.Seen.Add(item.id);
            Save();
        }
    }
    private static bool IsSelf(string app) => string.IsNullOrEmpty(app) ||
        app.StartsWith(Package.Current.Id.FamilyName + "!", StringComparison.OrdinalIgnoreCase);
    private static string Limit(string? text, int max) => text == null ? "" : text[..Math.Min(text.Length, max)];

    internal async Task Configure(Window owner, string expected)
    {
        if (configuring) return;
        configuring = true;
        var token = epoch.Token;
        try
        {
            await serial.WaitAsync(token);
            try
            {
                await Bind(token);
                if (expected != revision || revision == null) throw new InvalidOperationException("identity_changed");
                var catalog = await runtime.Request("/hh-api/v1/connections/catalog", revision, null, token);
                token.ThrowIfCancellationRequested();
                if (!IsConnected(catalog)) throw new InvalidOperationException("not_connected");
                var access = await Listener.RequestAccessAsync();
                token.ThrowIfCancellationRequested();
                if (access != UserNotificationListenerAccessStatus.Allowed)
                {
                    Phase = "permission";
                    if (access == UserNotificationListenerAccessStatus.Denied)
                        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("ms-settings:privacy-notifications") { UseShellExecute = true })?.Dispose();
                    return;
                }
                var visible = await Listener.GetNotificationsAsync(NotificationKinds.Toast);
                token.ThrowIfCancellationRequested();
                var apps = ledger.Apps.ToDictionary(p => p.Key, p => p.Value.Name);
                foreach (var toast in visible)
                {
                    try
                    {
                        var app = toast.AppInfo;
                        if (IsSelf(app.AppUserModelId)) continue;
                        var name = app.DisplayInfo.DisplayName;
                        apps[app.AppUserModelId] = Limit(string.IsNullOrWhiteSpace(name) ? app.AppUserModelId : name, 250);
                    }
                    catch (System.Runtime.InteropServices.COMException) { }
                }
                var dialog = new Window { Owner = owner, Title = runtime.Text("notifications.sources"), Width = 400, Height = 430,
                    WindowStartupLocation = WindowStartupLocation.CenterOwner };
                dialog.PreviewKeyDown += DesktopWindow.CloseOnShortcut;
                var layout = new DockPanel { Margin = new Thickness(16) };
                var hint = new TextBlock { TextWrapping = TextWrapping.Wrap, Text = runtime.Text("notifications.chooseSources") };
                DockPanel.SetDock(hint, Dock.Top); layout.Children.Add(hint);
                var save = new Button { Content = runtime.Text("notifications.saveSources"), IsDefault = true, Margin = new Thickness(0,8,0,0) };
                DockPanel.SetDock(save, Dock.Bottom); layout.Children.Add(save);
                var choices = new StackPanel();
                var checks = new Dictionary<string, CheckBox>();
                foreach (var (id, name) in apps.OrderBy(p => p.Value))
                {
                    var check = new CheckBox { Content = name, ToolTip = id, IsChecked = ledger.Apps.ContainsKey(id), Margin = new Thickness(0,4,0,4) };
                    choices.Children.Add(check); checks.Add(id, check);
                }
                layout.Children.Add(new ScrollViewer { Content = choices }); dialog.Content = layout;
                save.Click += (_, _) => dialog.DialogResult = true;
                using var cancel = token.Register(() => dispatcher.BeginInvoke(() => { if (dialog.IsVisible) dialog.Close(); }));
                if (dialog.ShowDialog() != true) return;
                token.ThrowIfCancellationRequested();
                foreach (var (id, check) in checks)
                {
                    if (check.IsChecked == true) ledger.Apps.TryAdd(id, new(apps[id], DateTimeOffset.UtcNow));
                    else ledger.Apps.Remove(id);
                }
                foreach (var p in ledger.Pending.Values.Where(p => !ledger.Apps.ContainsKey(p.appId)).ToArray()) ledger.Pending.Remove(p.id);
                Save();
            }
            finally { serial.Release(); }
        }
        finally { configuring = false; }
        Tick();
    }
    public void Dispose()
    {
        disposed = true;
        timer.Stop();
        runtime.ScopeChanged -= Reset;
        ResetScope(false);
        epoch.Dispose();
    }
}
