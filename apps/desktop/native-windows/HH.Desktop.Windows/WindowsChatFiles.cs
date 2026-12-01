using System;
using System.IO;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Media.Imaging;
using Windows.Storage;
using Windows.System;

namespace HH.Desktop.Windows;

internal static class WindowsChatFiles
{
    internal static async Task Act(InstalledRuntime runtime, string input, Func<bool> current)
    {
        using var json = JsonDocument.Parse(input);
        var args = json.RootElement;
        var identity = args.GetProperty("identity").GetString();
        var method = args.GetProperty("method").GetString();
        var path = args.GetProperty("path").GetString();
        if (path is not { Length: > 0 and <= 8192 } || method is not
            ("copyImage" or "copyMessageImage" or "openLocalFile" or "revealLocalFile"))
            throw new InvalidDataException();
        var query = "?path=" + Uri.EscapeDataString(path);
        if (args.TryGetProperty("conversationId", out var conv))
            query += "&conversationId=" + Uri.EscapeDataString(conv.GetString()!);
        var copy = method is "copyImage" or "copyMessageImage";
        if (method == "copyMessageImage") query += "&message=true";
        var response = await runtime.Request((copy ? "/hh-attachments/image" : "/windows-host/file") + query, identity, null, default);
        var value = response.GetString() ?? throw new InvalidDataException();
        var file = copy ? null : await StorageFile.GetFileFromPathAsync(value);
        var folder = method == "revealLocalFile" ? await file!.GetParentAsync() : null;
        await runtime.RequireIdentity(identity, default);
        if (!current()) throw new OperationCanceledException();
        if (copy) {
            using var stream = new MemoryStream(Convert.FromBase64String(value[(value.IndexOf(',') + 1)..]));
            var bitmap = BitmapFrame.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
            Clipboard.SetImage(bitmap);
        } else if (method == "revealLocalFile") {
            var options = new FolderLauncherOptions();
            options.ItemsToSelect.Add(file);
            if (folder == null || !await Launcher.LaunchFolderAsync(folder, options)) throw new IOException();
        } else if (!await Launcher.LaunchFileAsync(file!)) throw new IOException();
    }
}
