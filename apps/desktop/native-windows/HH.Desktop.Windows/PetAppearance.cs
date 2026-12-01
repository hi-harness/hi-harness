using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Media.Imaging;

namespace HH.Desktop.Windows;

internal sealed class PetAppearance
{
    internal sealed record Frame(BitmapSource Image, int Ms);
    private sealed record Motion(Frame[][] Sequences, int? Selection);
    private readonly Dictionary<string, Motion> clips;
    private readonly Dictionary<string, (long Since, int Index)> choices = new();
    internal JsonElement Item { get; }
    internal BitmapSource[]? LookDirections { get; }

    private PetAppearance(JsonElement item, Dictionary<string, BitmapSource[]> sheets)
    {
        Item = item;
        var definition = item.GetProperty("definition");
        var atlas = definition.GetProperty("atlas").GetString()!;
        if (definition.TryGetProperty("lookDirections", out var directions))
            LookDirections = directions.EnumerateArray().Select(frame => sheets[atlas][frame.GetInt32()]).ToArray();
        Frame[] Sequence(JsonElement clip)
        {
            var images = sheets[clip.TryGetProperty("atlas", out var sheet) ? sheet.GetString()! : atlas];
            var times = clip.GetProperty("durationsMs");
            return clip.GetProperty("frames").EnumerateArray().Select((f, i) =>
                new Frame(images[f.GetInt32()], times[i].GetInt32())).ToArray();
        }
        clips = definition.GetProperty("clips").EnumerateObject().ToDictionary(c => c.Name, c => {
            var sequences = new List<Frame[]> { Sequence(c.Value) };
            if (c.Value.TryGetProperty("variants", out var variants))
                sequences.AddRange(variants.EnumerateArray().Select(Sequence));
            int? selected = c.Value.TryGetProperty("selection", out var selection) && selection.ValueKind == JsonValueKind.String
                ? null : selection.ValueKind == JsonValueKind.Number ? selection.GetInt32() : 0;
            return new Motion(sequences.ToArray(), selected);
        });
    }

    internal Frame[] Clip(string state)
    {
        var motion = clips[state];
        if (motion.Selection is int fixedIndex) return motion.Sequences[fixedIndex];
        long now = Environment.TickCount64;
        if (!choices.TryGetValue(state, out var choice) || now - choice.Since >= 300_000)
            choices[state] = choice = (now, Random.Shared.Next(motion.Sequences.Length));
        return motion.Sequences[choice.Index];
    }

    internal string Name(string language)
    {
        var source = Item.TryGetProperty("localization", out var localization) ? localization : Item;
        if (source.TryGetProperty("translations", out var names))
            foreach (var tag in new[] {language, language.Split('-')[0]})
                foreach (var translation in names.EnumerateObject())
                    if (translation.Name.Equals(tag, StringComparison.OrdinalIgnoreCase) &&
                        translation.Value.TryGetProperty("name", out var name) && !string.IsNullOrWhiteSpace(name.GetString()))
                        return name.GetString()!;
        return Item.GetProperty("name").GetString()!;
    }

    internal static PetAppearance Bundled(string directory)
    {
        var item = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(Path.Combine(directory, "pet.json")));
        var def = item.GetProperty("definition");
        var path = def.GetProperty("atlas").GetString()!;
        return new(item, new() { [path] = Decode(File.ReadAllBytes(Path.Combine(directory, path)), def, def, false) });
    }

    internal static async Task<PetAppearance> Load(string? resources, JsonElement item,
        Func<string, CancellationToken, Task<byte[]>> read, CancellationToken token)
    {
        var def = item.GetProperty("definition");
        var grids = new List<JsonElement> { def };
        if (def.TryGetProperty("sheets", out var more)) grids.AddRange(more.EnumerateArray());
        var files = item.GetProperty("files").EnumerateArray().ToDictionary(f => f.GetProperty("path").GetString()!,
            f => f.GetProperty("sha256").GetString());
        var sheets = new Dictionary<string, BitmapSource[]>();
        foreach (var grid in grids)
        {
            var path = grid.GetProperty("atlas").GetString()!;
            var bytes = await read(path, token);
            if (bytes.Length > 20 * 1024 * 1024 || Convert.ToHexStringLower(SHA256.HashData(bytes)) != files[path])
                throw new InvalidDataException("invalid_pet_sheet");
            var gif = path.EndsWith(".gif", StringComparison.Ordinal);
            if (gif || path.EndsWith(".svg", StringComparison.Ordinal))
                bytes = await Rasterize(resources ?? throw new InvalidDataException("unsupported_dev_pet_sheet"), bytes, token);
            sheets[path] = await Task.Run(() => Decode(bytes, def, grid, gif), token);
        }
        return new(item, sheets);
    }

    private static async Task<byte[]> Rasterize(string resources, byte[] input, CancellationToken token)
    {
        var start = new ProcessStartInfo(Path.Combine(resources, "bin", "node.exe")) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true };
        start.Environment.Remove("NODE_OPTIONS");
        start.Environment.Remove("NODE_PATH");
        start.ArgumentList.Add(Path.Combine(resources, "pet-sheet.mjs"));
        using var process = Process.Start(start)!;
        using var stop = token.Register(() => { try { process.Kill(); } catch (InvalidOperationException) { } });
        using var output = new MemoryStream();
        var read = process.StandardOutput.BaseStream.CopyToAsync(output, token);
        try { await process.StandardInput.BaseStream.WriteAsync(input, token); }
        finally { process.StandardInput.Close(); }
        await Task.WhenAll(read, process.WaitForExitAsync(token));
        if (process.ExitCode != 0) throw new InvalidDataException("invalid_pet_sheet");
        return output.ToArray();
    }

    private static BitmapSource[] Decode(byte[] bytes, JsonElement def, JsonElement grid, bool vertical)
    {
        using var stream = new MemoryStream(bytes);
        var atlas = BitmapFrame.Create(stream, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
        atlas.Freeze();
        int count = grid.GetProperty("columns").GetInt32() * grid.GetProperty("rows").GetInt32();
        int cols = vertical ? 1 : grid.GetProperty("columns").GetInt32();
        int w = def.GetProperty("frameWidth").GetInt32(), h = def.GetProperty("frameHeight").GetInt32();
        if (atlas.PixelWidth != cols * w || atlas.PixelHeight != count / cols * h) throw new InvalidDataException("invalid_pet_grid");
        return Enumerable.Range(0, count).Select(i => {
            var frame = new CroppedBitmap(atlas, new Int32Rect(i % cols * w, i / cols * h, w, h));
            frame.Freeze();
            return (BitmapSource)frame;
        }).ToArray();
    }
}
