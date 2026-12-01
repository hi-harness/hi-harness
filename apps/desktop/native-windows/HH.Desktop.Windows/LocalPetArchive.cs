using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;

namespace HH.Desktop.Windows;

internal static class LocalPetArchive
{
    internal const int MaxBytes = 20 * 1024 * 1024;

    internal static byte[] Read(string path, CancellationToken token)
    {
        var root = new DirectoryInfo(Path.GetFullPath(path));
        for (var directory = root; directory != null; directory = directory.Parent)
            Check(directory, true);
        var assets = new DirectoryInfo(Path.Combine(root.FullName, "assets"));
        Check(assets, true);
        var files = assets.EnumerateFileSystemInfos().Take(33).ToArray();
        if (files.Length is < 1 or > 32) throw new InvalidDataException();
        using var output = new MemoryStream();
        int remaining = MaxBytes;
        using (var zip = new ZipArchive(output, ZipArchiveMode.Create, true))
        {
            Add(zip, new FileInfo(Path.Combine(root.FullName, "pet.json")), "pet.json", 65536);
            foreach (var file in files)
            {
                if (!Regex.IsMatch(file.Name, @"\A[A-Za-z0-9_-]+\.(png|svg|gif)\z"))
                    throw new InvalidDataException();
                Add(zip, file, "assets/" + file.Name, remaining);
            }
        }
        if (output.Length > MaxBytes) throw new InvalidDataException();
        return output.ToArray();

        void Add(ZipArchive zip, FileSystemInfo file, string name, int limit)
        {
            token.ThrowIfCancellationRequested();
            Check(file, false);
            using var input = File.OpenRead(file.FullName);
            if (input.Length <= 0 || input.Length > Math.Min(limit, remaining))
                throw new InvalidDataException();
            var length = checked((int)input.Length);
            var bytes = new byte[length];
            input.ReadExactly(bytes);
            if (input.ReadByte() != -1) throw new InvalidDataException();
            remaining -= length;
            using var entry = zip.CreateEntry(name).Open();
            entry.Write(bytes);
        }
    }

    private static void Check(FileSystemInfo entry, bool directory)
    {
        var attributes = entry.Attributes;
        if (!entry.Exists || attributes.HasFlag(FileAttributes.ReparsePoint) ||
            attributes.HasFlag(FileAttributes.Directory) != directory)
            throw new InvalidDataException();
    }
}
