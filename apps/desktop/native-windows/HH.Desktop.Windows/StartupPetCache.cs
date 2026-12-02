using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace HH.Desktop.Windows;

internal static class StartupPetCache
{
    private const int MaxBytes = 8 * 1024 * 1024;
    private sealed record CachedFrame(byte[] Png, int Ms);

    private static string FilePath(string directory) => Path.Combine(directory, "startup-pet.json");

    internal static PetAppearance.Frame[]? Read(string directory)
    {
        try {
            using var file = File.OpenRead(FilePath(directory));
            if (file.Length > MaxBytes) return null;
            var frames = JsonSerializer.Deserialize<CachedFrame[]>(file);
            if (frames == null || frames.Length is < 1 or > 64 ||
                frames.Any(frame => frame == null || frame.Png == null || frame.Ms is < 16 or > 2000))
                return null;
            return frames.Select(frame => {
                using var png = new MemoryStream(frame.Png, writable: false);
                var image = BitmapFrame.Create(png, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
                return new PetAppearance.Frame(image, frame.Ms);
            }).ToArray();
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or
            JsonException or NotSupportedException or FormatException) {
            return null;
        }
    }

    internal static void Save(string directory, PetAppearance? appearance)
    {
        var file = FilePath(directory);
        try {
            if (appearance == null) {
                File.Delete(file);
                return;
            }
            var frames = appearance.Clip("waiting").Select(frame => {
                var image = frame.Image;
                double scale = 192.0 / Math.Max(image.PixelWidth, image.PixelHeight);
                BitmapSource thumbnail = scale < 1
                    ? new TransformedBitmap(image, new ScaleTransform(scale, scale))
                    : image;
                var encoder = new PngBitmapEncoder();
                encoder.Frames.Add(BitmapFrame.Create(thumbnail));
                using var png = new MemoryStream();
                encoder.Save(png);
                return new CachedFrame(png.ToArray(), frame.Ms);
            }).ToArray();
            var bytes = JsonSerializer.SerializeToUtf8Bytes(frames);
            if (bytes.Length > MaxBytes) {
                File.Delete(file);
                return;
            }
            File.WriteAllBytes(file + ".tmp", bytes);
            File.Move(file + ".tmp", file, true);
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException) {
            Console.Error.WriteLine("startup_pet_cache: " + error.GetType().Name);
        }
    }
}
