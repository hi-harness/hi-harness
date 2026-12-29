using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;

namespace HH.Desktop.Windows;

internal static class OrganizationPackage
{
    private static bool IsProfile(string name) => Regex.IsMatch(name, @"\Aorg-[a-f0-9]{32}\z");
    internal static bool IsTeamRuntime(InstalledRuntime runtime) =>
        runtime.OwnsLocalRuntime && IsProfile(Path.GetFileName(runtime.Data));
    public static string BaseDirectory(string data) =>
        IsProfile(Path.GetFileName(data)) ? Path.GetDirectoryName(data)! : data;
    public static string SelectDirectory(string data)
    {
        var path = Path.Combine(data, "organization-state.json");
        if (!File.Exists(path)) return data;
        using var state = JsonDocument.Parse(File.ReadAllBytes(path));
        if (state.RootElement.GetProperty("personal").GetBoolean()) return data;
        var name = state.RootElement.GetProperty("active").GetProperty("profile").GetString();
        if (name == null || !IsProfile(name)) throw new InvalidDataException();
        var directory = Directory.CreateDirectory(Path.Combine(data, name));
        if ((directory.Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
        return directory.FullName;
    }

    private static async Task<JsonElement> Command(InstalledRuntime runtime, object input)
    {
        if (!runtime.OwnsLocalRuntime) throw new InvalidOperationException();
        var start = new ProcessStartInfo(Path.Combine(runtime.Resources, "bin", "node.exe")) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8,
            StandardInputEncoding = new UTF8Encoding(false), WorkingDirectory = runtime.Data
        };
        start.Environment.Remove("NODE_OPTIONS");
        start.Environment.Remove("NODE_PATH");
        PrivateStorage.ApplySystemTempEnvironment(start);
        start.ArgumentList.Add(Path.Combine(runtime.Resources, "app", "dist", "desktop.js"));
        start.ArgumentList.Add("organization");
        start.ArgumentList.Add(runtime.Data);
        start.ArgumentList.Add(runtime.Resources);
        using var process = Process.Start(start) ?? throw new IOException();
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(2));
        using var abort = timeout.Token.Register(() => { try { process.Kill(true); } catch (InvalidOperationException) { } });
        var output = process.StandardOutput.ReadToEndAsync();
        await process.StandardInput.WriteAsync(JsonSerializer.Serialize(input));
        process.StandardInput.Close();
        await process.WaitForExitAsync();
        if (process.ExitCode != 0) throw new InvalidDataException();
        using var result = JsonDocument.Parse(await output);
        return result.RootElement.Clone();
    }

    internal static async Task<string> Desktop(InstalledRuntime? runtime)
    {
        if (runtime == null || !runtime.OwnsLocalRuntime) return "";
        var script = "window.__hhOrganizationManager=true;\n";
        if (!IsTeamRuntime(runtime)) return script;
        var presentation = await Command(runtime, new { action = "desktop" });
        return script + presentation.GetProperty("script").GetString();
    }

    private static string ReadText(JsonElement input, string key)
    {
        if (input.ValueKind != JsonValueKind.Object || !input.TryGetProperty(key, out var field) ||
            field.ValueKind != JsonValueKind.String || field.GetString() is not { Length: > 0 } value ||
            Regex.IsMatch(value, @"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]")) throw new InvalidDataException();
        return value;
    }

    private static (string Registry, string PackageName) ReadSource(JsonElement input)
    {
        var registry = ReadText(input, "registry");
        var packageName = ReadText(input, "packageName");
        if (registry.Length > 2048 || packageName.Length > 214) throw new InvalidDataException();
        return (registry, packageName);
    }

    private static string ReviewSourceChange(bool en, (string Registry, string PackageName) previous,
        (string Registry, string PackageName) next) =>
        string.Join("\n\n",
            (en ? "Current source" : "当前来源") + "  " + previous.PackageName + "\n" + previous.Registry,
            (en ? "Switch to" : "切换至") + "  " + next.PackageName + "\n" + next.Registry,
            en ? "Packs from this source can access existing team data and any shared history. Future updates will use this source."
               : "此来源的插件包可访问现有团队数据和已共享的历史记录。后续更新将使用此来源。");

    private static (object Request, bool ChangingSource) PreviewRequest(string value)
    {
        if (value == "update") return (new { action = "previewNpm" }, false);
        if (value.Length > 16 * 1024) throw new InvalidDataException();
        using var document = JsonDocument.Parse(value, new JsonDocumentOptions { MaxDepth = 2 });
        var input = document.RootElement;
        var action = ReadText(input, "action");
        if (action is not ("install" or "changeSource") || input.EnumerateObject().Count() != 3)
            throw new InvalidDataException();
        var (registry, packageName) = ReadSource(input);
        var changingSource = action == "changeSource";
        return (new { action = changingSource ? "previewSource" : "previewNpm", registry, packageName }, changingSource);
    }

    internal static async Task<string?> Manage(Window owner, InstalledRuntime runtime, string value, Func<bool> current)
    {
        if (value is "status" or "check") return (await Command(runtime, new { action = value })).GetRawText();
        var en = runtime.Language == "en";
        object request;
        string title;
        string prompt;
        if (value == "update" || value.StartsWith('{'))
        {
            var (preview, changingSource) = PreviewRequest(value);
            var info = await Command(runtime, preview);
            if (!info.TryGetProperty("source", out var source) || !info.TryGetProperty("permissions", out var permissions))
                throw new InvalidDataException();
            var (registry, packageName) = ReadSource(source);
            var revision = ReadText(info, "revision");
            var generation = ReadText(info, "generation");
            var name = ReadText(info, "name");
            var version = ReadText(info, "version");
            var access = string.Join(", ", permissions.EnumerateArray().Select(item => item.GetString()));
            // Bind the confirmation to the host preview, including the stored source for an update.
            request = new { action = changingSource ? "changeSource" : "installNpm", source = new { registry, packageName }, revision, generation };
            string sourceReview;
            if (changingSource)
            {
                if (!info.TryGetProperty("previousSource", out var old)) throw new InvalidDataException();
                var previous = ReadSource(old);
                if (previous == (registry, packageName)) throw new InvalidDataException();
                title = en ? "Change team plugin pack source?" : "修改团队插件包来源？";
                sourceReview = ReviewSourceChange(en, previous, (registry, packageName));
            }
            else
            {
                title = value == "update"
                    ? (en ? "Update team plugin pack?" : "更新团队插件包？")
                    : (en ? "Install team plugin pack?" : "安装团队插件包？");
                sourceReview = (en ? "npm registry" : "npm 源") + "  " + registry + "\n\n" +
                    (en ? "Package" : "包名") + "  " + packageName;
            }
            prompt = string.Join("\n\n",
                en ? "This team plugin pack can read and change your files and access the network with your privileges. Verify the source before continuing." :
                     "团队插件包能以你的权限读取和修改本机文件、访问网络。请核对来源，仅安装信任的包。",
                sourceReview,
                (en ? "Version" : "版本") + "  " + version + "  (" + name + ")",
                (en ? "Declared permissions" : "声明的权限") + "  " + access,
                (en ? "Manifest SHA-256" : "清单 SHA-256") + "  " + revision,
                en ? "Quit and reopen the app after installation." : "安装后请退出并重新打开应用。");
            if (info.TryGetProperty("workspaceApplication", out _))
            {
                var app = ReadText(info, "workspaceApplication");
                if (!Regex.IsMatch(app, @"\A[A-Za-z][A-Za-z0-9_-]{0,62}\z")) throw new InvalidDataException();
                prompt = (en
                    ? $"This team plugin pack will share any compatible local history with the standalone {app} desktop. Quit the other app first. Only one app can use this data at a time."
                    : $"如果已有兼容的本机数据，将共用 {app} 独立客户端的本机历史记录。请先退出另一客户端，两端无法同时使用这份数据。") + "\n\n" + prompt;
            }
        }
        else
        {
            title = value switch {
                "enable" => en ? "Use organization workspace?" : "进入组织空间？",
                "personal" => en ? "Use personal workspace?" : "切换到个人空间？",
                "rollback" => en ? "Restore the previous team plugin pack?" : "恢复之前安装的团队插件包？",
                "uninstall" => en ? "Uninstall team plugin pack?" : "卸载团队插件包？",
                _ => throw new InvalidDataException()
            };
            var state = await Command(runtime, new { action = "status" });
            request = new { action = value, generation = ReadText(state, "generation") };
            prompt = en ? "Changes take effect on restart. Workspace data will be kept." : "重启后生效，工作区数据将保留。";
            if (value == "rollback" && state.TryGetProperty("active", out var active) && active.TryGetProperty("source", out var currentSource))
            {
                if (!state.TryGetProperty("previous", out var previous) || !previous.TryGetProperty("source", out var old))
                    throw new InvalidDataException();
                var fromSource = ReadSource(currentSource);
                var toSource = ReadSource(old);
                if (fromSource != toSource) prompt = ReviewSourceChange(en, fromSource, toSource) + "\n\n" + prompt;
                prompt = (en ? "Restore version" : "回退至版本") + "  " + ReadText(previous, "version") + "\n\n" + prompt;
            }
        }
        if (!current() || MessageBox.Show(owner, prompt, title, MessageBoxButton.YesNo,
            MessageBoxImage.Warning, MessageBoxResult.No) != MessageBoxResult.Yes || !current()) return null;
        return (await Command(runtime, request)).GetRawText();
    }
}
