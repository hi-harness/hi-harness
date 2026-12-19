using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace HH.Desktop.Windows;

// One feed per signed-in identity. Device pairing only enables an extra delivery channel.
internal sealed class PetAttention(
    Func<string, object?, CancellationToken, Task<JsonElement>> request,
    Func<JsonElement, PetOutputs.Target?> select,
    Action changed,
    CancellationToken scope)
{
    private bool reading;
    private int interval;
    private readonly PetOutputs outputs = new();
    internal JsonElement? Snapshot { get; private set; }

    internal void Disconnect()
    {
        interval++;
        outputs.Clear();
        if (Snapshot == null) return;
        Snapshot = null;
        changed();
    }

    internal async Task Refresh()
    {
        if (reading || scope.IsCancellationRequested) return;
        var current = interval;
        JsonElement snapshot;
        reading = true;
        try {
            using var read = CancellationTokenSource.CreateLinkedTokenSource(scope);
            read.CancelAfter(TimeSpan.FromSeconds(8));
            snapshot = await request("/windows-host/attention", null, read.Token);
            read.Token.ThrowIfCancellationRequested();
        }
        catch (Exception) when (scope.IsCancellationRequested || current != interval) { return; }
        catch (HttpRequestException ex) when (ex.StatusCode is HttpStatusCode.Unauthorized
            or HttpStatusCode.Conflict or HttpStatusCode.Forbidden) { throw; }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException
            or IOException or JsonException or InvalidDataException) {
            Disconnect();
            Console.Error.WriteLine("pet_attention: " + error.GetType().Name);
            return;
        }
        finally { reading = false; }

        if (current != interval || scope.IsCancellationRequested) return;
        var previous = Snapshot;
        Snapshot = snapshot;
        changed();
        // Release the read lock before claiming. New snapshots can resolve approvals during a slow claim.
        try { await outputs.Deliver(previous, snapshot, select, request, scope); }
        catch (Exception ex) when (scope.IsCancellationRequested && ex is
            OperationCanceledException or HttpRequestException or IOException) { }
    }
}
