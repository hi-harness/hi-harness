using System;
using System.IO;
using System.Net.Http;
using System.Text.Json;

namespace HH.Desktop.Windows;

internal static class InstalledRequestBody
{
    private const int JsonLimit = 128 * 1024;

    // WebView request streams are apartment-bound. Read them on the UI thread.
    public static ByteArrayContent? Read(Stream input, string path, bool binary)
    {
        int limit = binary ? 20 * 1024 * 1024 :
            path == "/hh-api/v1/chat/skills" ? 1024 * 1024 : JsonLimit;
        using var bytes = new MemoryStream();
        byte[] chunk = new byte[8192];
        int count;
        while ((count = input.Read(chunk)) != 0)
        {
            if (bytes.Length + count > limit)
            {
                if (limit != JsonLimit || path != "/hh-api/v1/plugins/install" ||
                    !IsTrial(bytes.GetBuffer().AsSpan(0, (int)bytes.Length))) return null;
                // The 8 MiB selection is base64-encoded, with JSON and per-file metadata.
                limit = 12 * 1024 * 1024;
            }
            bytes.Write(chunk, 0, count);
        }
        return new ByteArrayContent(bytes.GetBuffer(), 0, (int)bytes.Length);
    }

    // Inspect only the envelope. The Runtime validates the complete trial payload.
    private static bool IsTrial(ReadOnlySpan<byte> prefix)
    {
        var json = new Utf8JsonReader(prefix, isFinalBlock: false, state: default);
        try
        {
            if (!json.Read() || json.TokenType != JsonTokenType.StartObject ||
                !json.Read() || json.TokenType != JsonTokenType.PropertyName) return false;
            if (json.ValueTextEquals("inspect"u8) &&
                (!json.Read() || json.TokenType != JsonTokenType.True ||
                 !json.Read() || json.TokenType != JsonTokenType.PropertyName)) return false;
            return json.ValueTextEquals("trial"u8) && json.Read() && json.TokenType == JsonTokenType.StartObject;
        }
        catch (JsonException) { return false; }
    }
}
