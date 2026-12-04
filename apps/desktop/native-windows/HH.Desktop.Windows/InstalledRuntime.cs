using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace HH.Desktop.Windows;

internal sealed record RuntimeStorageMigrationProgress(string Phase, long? Completed, long? Total, long? PhaseStartedAt);

internal sealed partial class InstalledRuntime : IDisposable
{
    internal static readonly Uri Origin = new("https://hh-desktop.invalid/");
    internal static readonly Uri Backend = new("http://hh-desktop.invalid/");
    internal readonly string Resources = Path.Combine(AppContext.BaseDirectory, "Resources");
    internal readonly string Data;
    internal RuntimeLog Log { get; }
    internal readonly string Key = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
    internal readonly CookieContainer Cookies = new();
    private readonly string pipe = "hh-" + Guid.NewGuid().ToString("N");
    private readonly SafeFileHandle job = RuntimeWorker.CreateJob();
    private Process? service;
    private readonly object inputLock = new();
    private Task pendingInput = Task.CompletedTask;
    private bool stopping;
    private string sessionFile = null!;
    internal string Language { get; private set; }
    internal HttpClient Http { get; }
    internal const int StorageDesktopRestartExitCode = 80;
    internal string? StorageRelaunchOperationId { get; private set; }
    internal async Task<int> WaitForExit()
    {
        var process = service!;
        await process.WaitForExitAsync();
        return process.ExitCode;
    }
    internal event Action? CodexReady;
    internal event Action? EmbeddingReady;
    internal event Action? StoragePrimaryReady;
    internal event Action<RuntimeStorageMigrationProgress?>? StorageStartupProgress;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint processId);

    private readonly string? descriptor;
    private readonly string? descriptorHash;
    internal bool OwnsLocalRuntime => descriptor == null;
    internal string? PairedDevice { get; private set; }
    internal string? PairedConnection { get; private set; }
    internal InstalledRuntime(string data, RuntimeLog log, string? descriptor, string? descriptorHash, JsonElement? connection)
    {
        this.descriptor = descriptor;
        this.descriptorHash = descriptorHash;
        if (connection is JsonElement selected) {
            if (selected.TryGetProperty("deviceId", out var device)) PairedDevice = device.GetString();
            if (selected.TryGetProperty("connectionId", out var binding)) PairedConnection = binding.GetString();
        }
        Data = data;
        Log = log;
        var preference = Path.Combine(Data, "desktop-language");
        var savedLanguage = File.Exists(preference) ? File.ReadAllText(preference) : null;
        Language = savedLanguage is "zh-CN" or "en" ? savedLanguage :
            System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh" ? "zh-CN" : "en";
        Http = new HttpClient(new SocketsHttpHandler {
            ConnectCallback = Connect, UseProxy = false, AllowAutoRedirect = false, UseCookies = false
        }) { BaseAddress = Backend, Timeout = TimeSpan.FromMinutes(10) };
        Http.DefaultRequestHeaders.Add("X-HH-Host", Key);
    }

    internal string Text(string key) => Text(key, Language);

    internal static string Text(string key, string language)
    {
        var english = language == "en";
        return key switch {
            "notifications.sources" => english ? "Notification sources" : "通知来源",
            "notifications.chooseSources" => english
                ? "Select apps to collect future notifications. Apps appear here when they have a notification in Notification Center."
                : "选择要采集新通知的应用。应用在通知中心有可见通知后，会出现在这里。",
            "notifications.saveSources" => english ? "Save" : "保存",
            "tray.outputNotifications" => english ? "Notify when pet is hidden" : "隐藏桌宠时发送系统提醒",
            "pet.title" => english ? "Desktop pet" : "桌宠",
            "startup.loading" => english ? "Starting…" : "启动中…",
            "diagnostics.export" => english ? "Export diagnostics" : "导出问题记录",
            "pet.panelSettings" => english ? "Pet settings" : "伙伴设置",
            "pet.closePanel" => english ? "Close panel" : "收起面板",
            "pet.empty" => english ? "No updates right now" : "暂时没有新动态",
            "pet.unavailable" => english ? "Updates unavailable" : "暂时无法获取动态",
            "pet.work" => english ? "Working" : "正在处理",
            "pet.queued" => english ? "Queued" : "排队中",
            "pet.action" => english ? "Needs attention" : "待处理",
            "pet.result" => english ? "Updates" : "新消息",
            "pet.viewMessages" => english ? "View messages" : "查看消息",
            "pet.open" => english ? "Open Main Chat" : "打开主聊",
            "pet.openMainTitle" => english ? "Main Chat" : "主聊",
            "pet.chatWith" => english ? "Chat with {0}" : "和 {0} 聊聊",
            "pet.mute" => english ? "Mute for one hour" : "安静一小时",
            "pet.resume" => english ? "Resume notifications" : "恢复提醒",
            "pet.manage" => english ? "Manage pets…" : "管理宠物…",
            "pet.preferenceSaveFailed" => english ? "Could not save the pet preference." : "无法保存桌宠偏好。",
            "tray.hidePet" => english ? "Hide desktop pet" : "隐藏桌宠",
            "tray.showPet" => english ? "Show desktop pet" : "显示桌宠",
            _ => throw new ArgumentOutOfRangeException(nameof(key))
        };
    }

    internal static (string Title, string? Summary) AttentionCopy(JsonElement item, string language)
    {
        var title = item.GetProperty("title").GetString()!;
        var summary = item.GetProperty("summary").GetString();
        if (!item.TryGetProperty("presentation", out var copy) || copy.ValueKind != JsonValueKind.Object ||
            !copy.TryGetProperty("variant", out var variant)) return (title, summary);
        return (language == "en", variant.GetString()) switch {
            (true, "approval") => ("Approval required", "Review the request and decide whether to approve it."),
            (true, "failed") => ("Run failed", "Open the conversation for details."),
            (true, "reply") => ("Reply ready", summary),
            (true, "result") => ("Result ready", summary),
            (true, "goal-update") => ("Goal updated", summary),
            (true, "message") => ("New message", summary),
            (false, "approval") => ("需要你确认", "查看审批请求，然后决定是否允许。"),
            (false, "failed") => ("这次处理没有完成", "打开会话查看失败原因。"),
            (false, "reply") => ("回复已准备好", summary),
            (false, "result") => ("结果已准备好", summary),
            (false, "goal-update") => ("目标有新进展", summary),
            (false, "message") => ("有新消息", summary),
            _ => (title, summary)
        };
    }

    internal void SaveLanguage(string language)
    {
        var preference = Path.Combine(Data, "desktop-language");
        File.WriteAllText(preference + ".tmp", language);
        File.Move(preference + ".tmp", preference, true);
        Language = language;
    }

    internal async ValueTask<Stream> Connect(SocketsHttpConnectionContext _, CancellationToken token)
    {
        var client = new NamedPipeClientStream(".", pipe, PipeDirection.InOut, PipeOptions.Asynchronous,
            System.Security.Principal.TokenImpersonationLevel.Identification);
        try
        {
            await client.ConnectAsync(5000, token).ConfigureAwait(false);
            if (!GetNamedPipeServerProcessId(client.SafePipeHandle, out var pid) ||
                service == null || service.HasExited || pid != service.Id)
                throw new IOException("unexpected_pipe_owner");
            return client;
        }
        catch { client.Dispose(); throw; }
    }

    public async Task Start()
    {
        Log.Event("runtime.starting");
        var start = new ProcessStartInfo(Path.Combine(Resources, "bin", "node.exe")) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = Data,
            StandardErrorEncoding = Encoding.UTF8
        };
        start.Environment.Remove("NODE_OPTIONS");
        start.Environment.Remove("NODE_PATH");
        start.Environment["PATH"] = Path.Combine(Resources, "bin") + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
        start.Environment["HH_WINDOWS_SECRET_HELPER"] = Environment.ProcessPath;
        start.Environment["HH_WINDOWS_PIPE_KEY"] = Key;
        start.ArgumentList.Add("--import");
        start.ArgumentList.Add(new Uri(Path.Combine(Resources, "worker-gate.mjs")).AbsoluteUri);
        var entryArgs = descriptor == null
            ? new[] { Path.Combine(Resources, "installed-entry.mjs"), Data, Resources, pipe, WindowsEdition.Workspace }
            : new[] { Path.Combine(Resources, "client-entry.mjs"), Data, pipe, descriptor, descriptorHash! };
        foreach (var arg in entryArgs)
            start.ArgumentList.Add(arg);
        var startup = Stopwatch.StartNew();
        if (OwnsLocalRuntime)
            start.Environment["HH_DESKTOP_START_STARTED_AT"] =
                DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture);
        else start.Environment.Remove("HH_STORAGE_STARTUP_OPERATION_ID");
        service = Process.Start(start) ?? throw new IOException("runtime_start_failed");
        service.ErrorDataReceived += (_, entry) => { if (entry.Data != null) Log.Write(entry.Data); };
        service.BeginErrorReadLine();
        if (!RuntimeWorker.AssignProcessToJobObject(job, service.SafeHandle))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        await service.StandardInput.BaseStream.WriteAsync(new byte[] { 1 });
        await service.StandardInput.BaseStream.FlushAsync();
        Log.Event("runtime.waiting_for_ready");
        var startupLimit = TimeSpan.FromSeconds(110);
        string? ready;
        do
        {
            var remaining = startupLimit - startup.Elapsed;
            if (remaining <= TimeSpan.Zero) throw new TimeoutException("runtime_not_ready");
            ready = await service.StandardOutput.ReadLineAsync().WaitAsync(remaining);
            if (!PublishStorageStartupProgress(ready)) break;
            startupLimit = TimeSpan.FromSeconds(600);
        } while (true);
        if (ready == null || !Regex.IsMatch(ready, @"\Aready [a-f0-9]{64}\z"))
        {
            Log.Event("runtime.invalid_ready_response");
            throw new IOException("runtime_not_ready");
        }
        if (OwnsLocalRuntime) {
            using var config = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(Data, "ingestion.json")));
            var windows = config.RootElement.GetProperty("windows");
            PairedDevice = windows.GetProperty("deviceId").GetString();
            PairedConnection = windows.TryGetProperty("connectionId", out var id) ? id.GetString() : "windows-local";
        }
        Log.Event("runtime.ready");
        StorageStartupProgress?.Invoke(null);
        if (descriptor != null) {
            var preferences = PrivateStorage.PrepareWorkspace("desktop-connections", installed: true);
            File.WriteAllText(Path.Combine(preferences, "last-connection"), descriptor);
        }
        sessionFile = Path.Combine(Data, "account-" + ready[6..] + ".dpapi");
        if (File.Exists(sessionFile))
        {
            var saved = ProtectedData.Unprotect(File.ReadAllBytes(sessionFile), null, DataProtectionScope.CurrentUser);
            Cookies.SetCookies(Backend, Encoding.UTF8.GetString(saved));
        }
        _ = ObserveCodexRestarts(ready[6..]);
    }

    internal Task ApplyCodex() => SendWorkerCommand("{\"kind\":\"apply_codex_account\"}");
    internal Task ApplyEmbedding() => !OwnsLocalRuntime ? Task.FromException(new InvalidOperationException("unavailable")) : SendWorkerCommand("{\"kind\":\"apply_embedding_settings\"}");
    internal async Task ApplyStoragePrimary(string? operationId, bool relaunchDesktop)
    {
        if (!OwnsLocalRuntime) throw new InvalidOperationException("unavailable");
        StorageRelaunchOperationId = relaunchDesktop ? operationId : null;
        var command = operationId == null
            ? JsonSerializer.Serialize(new { kind = "apply_storage_primary", relaunchDesktop })
            : JsonSerializer.Serialize(new { kind = "apply_storage_primary", relaunchDesktop, storageStartupOperationId = operationId });
        try { await SendWorkerCommand(command); }
        catch { StorageRelaunchOperationId = null; throw; }
    }

    private bool PublishStorageStartupProgress(string? line)
    {
        const string prefix = "startup-migration ";
        if (!OwnsLocalRuntime || line == null || !line.StartsWith(prefix, StringComparison.Ordinal) || line.Length > 1024)
            return false;
        try {
            using var state = JsonDocument.Parse(line[prefix.Length..]);
            var value = state.RootElement;
            var phase = value.GetProperty("phase").GetString();
            if (phase is not ("schema" or "copy" or "check" or "verify"))
                return false;
            long? Number(string key) => value.TryGetProperty(key, out var item) && item.TryGetInt64(out var number)
                ? number : null;
            var completed = Number("completed");
            var total = Number("total");
            if (completed < 0 || total <= 0 || completed > total) return false;
            StorageStartupProgress?.Invoke(new(phase, completed, total, Number("phaseStartedAt")));
            return true;
        } catch (Exception error) when (error is JsonException or InvalidOperationException or System.Collections.Generic.KeyNotFoundException) {
            return false;
        }
    }
    private Task SendWorkerCommand(string command)
    {
        lock (inputLock) {
            if (stopping) throw new InvalidOperationException("runtime_stopping");
            var writer = service!.StandardInput;
            return pendingInput = pendingInput.ContinueWith(_ => {
                writer.WriteLine(command);
                writer.Flush();
            }, TaskScheduler.Default);
        }
    }

    private async Task ObserveCodexRestarts(string serviceId)
    {
        try
        {
            while (await service!.StandardOutput.ReadLineAsync() is { } line)
            {
                if (PublishStorageStartupProgress(line)) continue;
                if (line == "startup-migration-reset") { StorageStartupProgress?.Invoke(null); continue; }
                if (line == "embedding-ready " + serviceId) { EmbeddingReady?.Invoke(); continue; }
                if (line == "storage-ready " + serviceId) {
                    StorageStartupProgress?.Invoke(null);
                    StoragePrimaryReady?.Invoke();
                    continue;
                }
                if (line != "codex-ready " + serviceId) continue;
                Log.Event("runtime.codex_ready");
                CodexReady?.Invoke();
            }
        }
        catch (Exception error) when (error is IOException or ObjectDisposedException)
        {
            Log.Event($"runtime.codex_status_stream_closed {error.GetType().Name}");
        }
        finally { StorageStartupProgress?.Invoke(null); }
    }

    internal event Action<bool>? ScopeChanged;
    internal long Generation { get; private set; }
    internal void EndInterval(bool disconnected = false)
    {
        Generation++;
        ScopeChanged?.Invoke(disconnected);
    }

    internal async Task<JsonElement> Request(string path, string? revision, object? body, CancellationToken token)
    {
        var address = new Uri(Backend, path);
        using var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, address);
        request.Headers.TryAddWithoutValidation("Cookie", Cookies.GetCookieHeader(address));
        if (revision != null) request.Headers.Add("x-hh-identity", revision);
        if (body != null) request.Content = JsonContent.Create(body);
        var generation = Generation;
        using var response = await Http.SendAsync(request, token);
        if (path == "/hh-account/session" && generation == Generation && !token.IsCancellationRequested)
            AcceptCookies(response);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>(token);
    }

    // The SSO proof is short-lived and stays in memory. Persist only the selected account.
    internal void AcceptCookies(HttpResponseMessage response)
    {
        if (!response.Headers.TryGetValues("Set-Cookie", out var headers)) return;
        foreach (var header in headers)
        {
            if (!header.StartsWith("hh_desktop_session=", StringComparison.Ordinal))
            {
                Cookies.SetCookies(response.RequestMessage!.RequestUri!, header);
                continue;
            }
            var parsed = new CookieContainer();
            parsed.SetCookies(Backend, header);
            var session = parsed.GetCookies(Backend)["hh_desktop_session"] ?? throw new InvalidDataException();
            var value = session.Name + "=" + session.Value + "; Path=/; HttpOnly; Expires=" + session.Expires.ToUniversalTime().ToString("R");
            var bytes = ProtectedData.Protect(Encoding.UTF8.GetBytes(value),
                null, DataProtectionScope.CurrentUser);
            File.WriteAllBytes(sessionFile + ".tmp", bytes);
            File.Move(sessionFile + ".tmp", sessionFile, true);
            Cookies.SetCookies(Backend, header);
            EndInterval();
        }
    }

    public void Dispose()
    {
        Http.Dispose();
        try
        {
            if (service != null && !service.HasExited)
            {
                lock (inputLock) {
                    stopping = true;
                    var writer = service.StandardInput;
                    _ = pendingInput.ContinueWith(_ => {
                        try { writer.Close(); }
                        catch (IOException) { Log.Event("runtime.input_closed"); }
                    }, TaskScheduler.Default);
                }
                service.WaitForExit(10_000);
            }
        }
        finally { job.Dispose(); service?.Dispose(); }
    }
}
