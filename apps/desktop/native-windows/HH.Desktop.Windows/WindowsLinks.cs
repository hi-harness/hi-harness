using System;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Text;

using System.Threading;
using System.Threading.Tasks;

namespace HH.Desktop.Windows;

internal sealed record WindowsLink(Guid? PetId, Guid? ReleaseId, string? LocalPath = null)
{
    internal const string Scheme = WindowsEdition.Workspace == "public" ? "hiharness-public" : "hiharness";
    private const int MaxLinkBytes = 8192;
    internal static WindowsLink? Parse(string text)
    {
        if (text == Scheme + "://chat" || text == Scheme + "://chat/") return new(null, null);
        const string prefix = Scheme + "://pets/import?";
        if (text.Length > MaxLinkBytes || !text.StartsWith(prefix, StringComparison.Ordinal)) return null;
        var query = text[prefix.Length..];
        if (query.StartsWith("path=", StringComparison.Ordinal) && query.IndexOfAny(['&', '#']) < 0)
        {
            var path = Uri.UnescapeDataString(query[5..].Replace('+', ' '));
            if (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' &&
                path[2] is '\\' or '/' && !path.Any(char.IsControl) && path.IndexOf(':', 2) < 0)
                return new(null, null, path);
            return null;
        }
        Guid? pet = null, release = null;
        var fields = text[prefix.Length..].Split('&');
        if (fields.Length != 2) return null;
        foreach (var field in fields) {
            var pair = field.Split('=');
            if (pair.Length != 2 || !Guid.TryParseExact(pair[1], "D", out var id)) return null;
            if (pair[0] == "petId") pet = id;
            else if (pair[0] == "releaseId") release = id;
        }
        return pet.HasValue && release.HasValue ? new(pet, release) : null;
    }

    internal static void Forward(string pipe, string link)
    {
        using var client = new NamedPipeClientStream(".", pipe, PipeDirection.Out, PipeOptions.CurrentUserOnly);
        client.Connect(3500);
        client.Write(Encoding.UTF8.GetBytes(link));
    }

    internal static async Task Listen(string pipe, Action<WindowsLink> receive, CancellationToken stop)
    {
        while (!stop.IsCancellationRequested) {
            using var server = new NamedPipeServerStream(pipe, PipeDirection.In, 1, PipeTransmissionMode.Byte,
                PipeOptions.CurrentUserOnly | PipeOptions.Asynchronous);
            try {
                await server.WaitForConnectionAsync(stop).ConfigureAwait(false);
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop);
                deadline.CancelAfter(TimeSpan.FromSeconds(3));
                var buffer = new byte[MaxLinkBytes + 1];
                int length = await server.ReadAtLeastAsync(buffer, buffer.Length, false, deadline.Token).ConfigureAwait(false);
                if (length <= MaxLinkBytes && Parse(Encoding.UTF8.GetString(buffer, 0, length)) is { } link)
                    receive(link);
            } catch (OperationCanceledException) when (!stop.IsCancellationRequested) { }
              catch (IOException) { }
        }
    }
}
