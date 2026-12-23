using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using Microsoft.Win32;

namespace HH.Desktop.Windows;

internal static class OrganizationPackage
{
    private static bool IsProfile(string name) => Regex.IsMatch(name, @"\Aorg-[a-f0-9]{32}\z");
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
        if (!IsProfile(Path.GetFileName(runtime.Data))) return script;
        var presentation = await Command(runtime, new { action = "desktop" });
        return script + presentation.GetProperty("script").GetString();
    }

    internal static async Task<string?> Manage(Window owner, InstalledRuntime runtime, string action, Func<bool> current)
    {
        if (action is not ("status" or "install" or "enable" or "personal" or "rollback" or "uninstall")) throw new InvalidDataException();
        var state = await Command(runtime, new { action = "status" });
        if (action == "status") return state.GetRawText();
        var generation = state.GetProperty("generation").GetString();
        var en = runtime.Language == "en";
        bool Confirm(string text) => current() && MessageBox.Show(owner, text, en ? "Organization plugin" : "组织插件",
            MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) == MessageBoxResult.Yes;
        object request = new { action, generation };
        var prompt = (en ? "Apply on restart and retain workspace data." : "重启后执行以下操作，保留工作区数据。") + "\n" + action;
        if (action == "install")
        {
            var trust = Path.Combine(BaseDirectory(runtime.Data), "organization.pub");
            if (!File.Exists(trust))
            {
                var picker = new OpenFileDialog { Filter = "Public key (*.pub)|*.pub",
                    Title = en ? "Select the publisher key provided separately by your administrator" : "选择管理员单独提供的发布公钥" };
                if (!current() || picker.ShowDialog(owner) != true) return null;
                if (new FileInfo(picker.FileName).Length > 8192) throw new InvalidDataException();
                var key = File.ReadAllBytes(picker.FileName);
                if (!Encoding.UTF8.GetString(key).StartsWith("-----BEGIN PUBLIC KEY-----", StringComparison.Ordinal)) throw new InvalidDataException();
                if (!Confirm((en ? "Verify this key file SHA-256. The publisher can run code on your device." :
                    "请向管理员核对公钥文件 SHA-256。信任后该发布者可在本机运行代码。") + "\n" + Convert.ToHexString(SHA256.HashData(key)))) return null;
                using var output = new FileStream(trust, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                output.Write(key);
            }
            var file = new OpenFileDialog { Filter = "HH (*.hhpack)|*.hhpack" };
            if (!current() || file.ShowDialog(owner) != true) return null;
            var archive = file.FileName;
            var info = await Command(runtime, new { action = "inspect", archive });
            var revision = info.GetProperty("revision").GetString();
            request = new { action, archive, generation, revision };
            prompt = info.GetProperty("name").GetString() + " " + info.GetProperty("version").GetString() + "\n" +
                info.GetProperty("permissions").GetRawText() + "\n" + revision + "\n" +
                (en ? "Runs code with your user privileges. Quit and restart after installation." : "以当前用户权限执行代码。安装后请退出并重启。");
        }
        if (!Confirm(prompt) || !current()) return null;
        return (await Command(runtime, request)).GetRawText();
    }
}
