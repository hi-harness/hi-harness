using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace HH.Desktop.Windows;

internal sealed class RuntimeLog
{
    private const long MaxBytes = 100 * 1024 * 1024;
    private const int ArchiveCount = 19;
    private readonly string directory;
    private readonly string path;
    private readonly string startupPath;
    private readonly object gate = new();
    private bool starting = true;

    internal RuntimeLog(string directory)
    {
        this.directory = directory;
        path = Path.Combine(directory, "runtime.log");
        startupPath = Path.Combine(directory,
            FormattableString.Invariant($"startup-{DateTime.UtcNow:yyyyMMdd-HHmmssfff}-{Environment.ProcessId}.log"));
        _ = Task.Run(CleanupStartupLogs);
    }

    internal void Event(string name, bool ready = false) =>
        Write($"[{DateTime.UtcNow:O}] windows-host {name}", ready);

    internal object CleanArchives(WindowsStorage storage, WindowsStorage.Archive[] confirmed)
    {
        lock (gate) return storage.Clean(confirmed);
    }

    internal void Write(string line, bool ready = false)
    {
        lock (gate)
        {
            try
            {
                var bytes = Encoding.UTF8.GetBytes(line + "\n");
                var active = new FileInfo(path);
                if (active.Exists && active.Length + bytes.Length > MaxBytes)
                {
                    var archives = Directory.EnumerateFiles(directory, "runtime.log.*")
                        .Where(file => WindowsStorage.ArchiveName(Path.GetFileName(file)))
                        .OrderBy(file => file, StringComparer.Ordinal).ToArray();
                    var next = archives.Length == 0 ? 1 : long.Parse(Path.GetExtension(archives[^1]).AsSpan(1)) + 1;
                    File.Move(path, path + FormattableString.Invariant($".{next:D12}"));
                    foreach (var archive in archives.Take(archives.Length + 1 - ArchiveCount))
                        File.Delete(archive);
                }
                Append(path, bytes);
                if (starting) Append(startupPath, bytes);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine($"runtime_log_write_failed {error.GetType().Name}");
            }
            if (ready) starting = false;
        }
    }

    private static void Append(string file, byte[] bytes)
    {
        using var output = new FileStream(file, FileMode.Append, FileAccess.Write, FileShare.Read | FileShare.Delete);
        output.Write(bytes);
    }

    private void CleanupStartupLogs()
    {
        try
        {
            var cutoff = DateTime.UtcNow.AddDays(-7);
            foreach (var file in new DirectoryInfo(directory).EnumerateFiles("startup-*.log"))
            {
                if (Regex.IsMatch(file.Name, @"\Astartup-[0-9]{8}-[0-9]{9}-[0-9]+\.log\z") &&
                    file.LastWriteTimeUtc < cutoff &&
                    (file.Attributes & FileAttributes.ReparsePoint) == 0)
                    file.Delete();
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            Event($"desktop.startup_log_cleanup_failed {error.GetType().Name}");
        }
    }
}
