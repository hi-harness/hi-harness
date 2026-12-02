using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

namespace HH.Desktop.Windows;

internal sealed partial class WindowsStorage(string directory)
{
    internal sealed record Archive(string Path, long Length, DateTime Created, DateTime Modified);

    [DllImport("kernel32.dll", EntryPoint = "GetCompressedFileSizeW", CharSet = CharSet.Unicode,
        ExactSpelling = true, SetLastError = true)]
    private static extern uint AllocatedSize(string file, out uint high);

    internal (Dictionary<string, long> Usage, Archive[] Archives) Scan()
    {
        var usage = new Dictionary<string, long> {
            ["data"] = 0, ["runtime"] = 0, ["history"] = 0, ["cache"] = 0, ["logs"] = 0, ["other"] = 0
        };
        var files = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = false,
            AttributesToSkip = FileAttributes.ReparsePoint };
        foreach (var file in Directory.EnumerateFiles(directory, "*", files))
        {
            var parts = Path.GetRelativePath(directory, file).Split(Path.DirectorySeparatorChar);
            if (parts[0] == "backups") continue;
            var low = AllocatedSize(file, out var high);
            if (low == uint.MaxValue)
            {
                var error = Marshal.GetLastPInvokeError();
                if (error is 2 or 3) continue;
                if (error != 0) throw new System.ComponentModel.Win32Exception(error);
            }
            usage[Category(parts[0], parts.Length > 1 ? parts[1] : null)] += ((long)high << 32) | low;
        }
        return (usage, Archives());
    }

    private Archive[] Archives() => new DirectoryInfo(directory).EnumerateFiles("runtime.log.*")
        .Where(file => ArchiveName(file.Name) && file.Exists && !file.Attributes.HasFlag(FileAttributes.ReparsePoint))
        .OrderByDescending(file => file.Name, StringComparer.Ordinal).Skip(1)
        .Select(file => new Archive(file.FullName, file.Length, file.CreationTimeUtc, file.LastWriteTimeUtc)).ToArray();

    internal object Clean(Archive[] confirmed)
    {
        var eligible = Archives().ToHashSet();
        int removed = 0, skipped = 0, failed = 0;
        foreach (var file in confirmed)
        {
            if (!eligible.Contains(file)) { skipped++; continue; }
            try { File.Delete(file.Path); removed++; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { failed++; }
        }
        return new { removed, skipped, failed };
    }

    internal static bool ArchiveName(string name) => Regex.IsMatch(name, @"\Aruntime\.log\.[0-9]{12}\z");

    private static string Category(string top, string? nested) => top switch
    {
        "data" => "data",
        "codex-cli" or "HH Helper" or "harnesses" => "runtime",
        "desktop-update" => "cache",
        "monitoring" or "runtime.log" => "logs",
        "codex-home" => nested switch {
            ".tmp" or "cache" or "models_cache.json" => "cache",
            "logs_2.sqlite" or "logs_2.sqlite-wal" or "logs_2.sqlite-shm" => "logs",
            _ => "history"
        },
        _ => ArchiveName(top) || Regex.IsMatch(top, @"\Astartup-[0-9]{8}-[0-9]{9}-[0-9]+\.log\z") ? "logs" : EditionCategory(top, nested)
    };

    private static string EditionCategory(string top, string? nested)
    {
        var category = "other";
        ClassifyEditionPath(top, nested, ref category);
        return category;
    }

    static partial void ClassifyEditionPath(string top, string? nested, ref string category);
}
