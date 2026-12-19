using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace HH.Desktop.Windows;

// Installed and development hosts use the same snapshot boundary and delivery protocol.
internal sealed class PetOutputs
{
    internal sealed record Target(string Channel, Func<string?, bool> Present);

    private static IEnumerable<JsonElement> Candidates(JsonElement snapshot) =>
        snapshot.GetProperty("items").EnumerateArray().Where(item =>
            item.TryGetProperty("outputRequestId", out _) && item.TryGetProperty("outputChannels", out var channels)
            && channels.GetArrayLength() > 0);

    private readonly OrderedDictionary<string, (JsonElement Item, Target Target)> pending = new();
    private HashSet<string> live = new();
    private bool delivering;
    private int interval;

    internal void Clear()
    {
        pending.Clear();
        live.Clear();
        interval++;
    }

    private static string Id(JsonElement item) => item.GetProperty("outputRequestId").GetString()!;

    internal async Task Deliver(JsonElement? previous, JsonElement snapshot, Func<JsonElement, Target?> select,
        Func<string, object, CancellationToken, Task<JsonElement>> post, CancellationToken token)
    {
        // The first snapshot after startup, sign-in or a lost connection is a baseline.
        if (previous is not { } before) return;
        var seen = Candidates(before).Select(Id).ToHashSet();
        live = Candidates(snapshot).Select(Id).ToHashSet();
        foreach (var id in pending.Keys.Where(id => !live.Contains(id)).ToArray()) pending.Remove(id);
        foreach (var item in Candidates(snapshot)) {
            var id = Id(item);
            if (!seen.Add(id) || select(item) is not { } target) continue;
            if (item.GetProperty("outputChannels").EnumerateArray().Any(channel => channel.GetString() == target.Channel))
                pending[id] = (item, target);
        }
        if (delivering) return;
        delivering = true;
        try {
            while (pending.Count > 0) {
                token.ThrowIfCancellationRequested();
                var (id, entry) = pending.First();
                pending.Remove(id);
                if (select(entry.Item)?.Channel != entry.Target.Channel) continue;
                try {
                    await DeliverOne(id, entry.Target, post, token);
                } catch (Exception error) when (!token.IsCancellationRequested && error is
                    HttpRequestException or IOException or OperationCanceledException or JsonException or InvalidDataException) {
                    // An unanswered claim or receipt may already have committed. Never replay it locally.
                    Console.Error.WriteLine("pet_output: " + error.GetType().Name);
                }
            }
        }
        finally { delivering = false; }
    }

    private async Task DeliverOne(string id, Target target,
        Func<string, object, CancellationToken, Task<JsonElement>> post, CancellationToken token)
    {
        var current = interval;
        var route = "/windows-host/outputs/" + id;
        using var claimTimeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        claimTimeout.CancelAfter(TimeSpan.FromSeconds(30));
        var claim = await post(route + "/claim", new { channelId = target.Channel }, claimTimeout.Token);
        token.ThrowIfCancellationRequested();
        if (claim.ValueKind != JsonValueKind.Object || !claim.TryGetProperty("deliveryId", out var delivery) ||
            delivery.ValueKind != JsonValueKind.String) return;
        var preview = claim.TryGetProperty("preview", out var text) && text.ValueKind == JsonValueKind.String
            ? text.GetString() : null;
        string state;
        try {
            state = current == interval && live.Contains(id) && target.Present(preview) ? "accepted" : "failed";
        } catch (Exception ex) {
            Console.Error.WriteLine("output_present: " + ex.GetType().Name);
            state = "unknown_outcome";
        }
        token.ThrowIfCancellationRequested();
        using var receiptTimeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        receiptTimeout.CancelAfter(TimeSpan.FromSeconds(8));
        await post(route + "/receipt", new { deliveryId = delivery.GetString(), state }, receiptTimeout.Token);
    }
}
