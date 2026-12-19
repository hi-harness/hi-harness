using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using HH.Desktop.Windows;

static void Check(bool condition) { if (!condition) throw new Exception("Unexpected pet delivery"); }
static JsonElement Snapshot(params string[] ids) => JsonSerializer.SerializeToElement(new {
    items = ids.Select(id => new {
        outputRequestId = id,
        outputChannels = new[] { id == "toast" ? "desktop_notification" : "companion_bubble" }
    })
});

var outputs = new PetOutputs();
var claims = new List<string>();
var receipts = new List<string>();
var shown = new List<string?>();
var cancelled = new CancellationTokenSource();
Task<JsonElement> Post(string path, object? payload, CancellationToken token)
{
    var body = JsonSerializer.SerializeToElement(payload);
    var id = path.Split('/')[3];
    if (path.EndsWith("/claim")) {
        Check(body.GetProperty("channelId").GetString() == "companion_bubble");
        claims.Add(id);
        if (id == "timeout") throw new TaskCanceledException();
        if (id == "unavailable") throw new System.Net.Http.HttpRequestException();
        if (id == "switched") cancelled.Cancel();
        if (id == "denied") return Task.FromResult(JsonSerializer.SerializeToElement(new { }));
        return Task.FromResult(JsonSerializer.SerializeToElement(new { deliveryId = id, preview = "preview " + id }));
    }
    Check(path.EndsWith("/receipt") && body.GetProperty("deliveryId").GetString() == id);
    if (id == "lost") throw new System.Net.Http.HttpRequestException();
    receipts.Add(id + ":" + body.GetProperty("state").GetString());
    return Task.FromResult(JsonSerializer.SerializeToElement(new { }));
}
PetOutputs.Target? Select(JsonElement item) =>
    item.GetProperty("outputRequestId").GetString() == "muted" ? null :
    new("companion_bubble", preview => { shown.Add(preview); return preview != "preview closed"; });

var initial = Snapshot("history");
await outputs.Deliver(null, initial, Select, Post, default);
var connected = Snapshot("history", "first", "first", "toast", "denied", "muted");
await outputs.Deliver(initial, connected, Select, Post, default);
await outputs.Deliver(connected, connected, Select, Post, default);
Check(claims.SequenceEqual(new[] { "first", "denied" }));
Check(receipts.SequenceEqual(new[] { "first:accepted" }));
Check(shown.SequenceEqual(new[] { "preview first" }));

var restored = Snapshot("history", "offline");
await outputs.Deliver(null, restored, Select, Post, default);
await outputs.Deliver(restored, Snapshot("offline", "closed", "fresh"), Select, Post, default);
Check(claims.SequenceEqual(new[] { "first", "denied", "closed", "fresh" }));
Check(receipts.SequenceEqual(new[] { "first:accepted", "closed:failed", "fresh:accepted" }));
try {
    await outputs.Deliver(restored, Snapshot("switched"), Select, Post, cancelled.Token);
    throw new Exception("Expected cancellation");
} catch (OperationCanceledException) when (cancelled.IsCancellationRequested) { }
Check(receipts.Count == 3 && shown.Count == 3);

var frames = new Queue<JsonElement?>(new JsonElement?[] {
    Snapshot("history"), Snapshot("lost", "timeout", "unavailable", "last"), null,
    Snapshot("offline"), Snapshot("offline", "restored")
});
var updates = 0;
Task<JsonElement> Feed(string path, object? body, CancellationToken token) =>
    path == "/windows-host/attention"
        ? Task.FromResult(frames.Dequeue() ?? throw new System.Net.Http.HttpRequestException())
        : Post(path, body, token);
var attention = new PetAttention(Feed, Select, () => updates++, default);
await attention.Refresh();
await attention.Refresh();
Check(updates == 2 && attention.Snapshot != null && receipts.Last() == "last:accepted");
Check(claims.TakeLast(4).SequenceEqual(new[] { "lost", "timeout", "unavailable", "last" }));
await attention.Refresh();
Check(attention.Snapshot == null);
await attention.Refresh();
await attention.Refresh();
Check(updates == 5 && !claims.Contains("offline") && claims.Last() == "restored");

var slow = new TaskCompletionSource<JsonElement>();
var frame = Snapshot();
Task<JsonElement> Slow(string path, object? body, CancellationToken token) =>
    path == "/windows-host/attention" ? Task.FromResult(frame) :
        path == "/windows-host/outputs/slow/claim" ? slow.Task : Post(path, body, token);
var live = new PetAttention(Slow, Select, () => updates++, default);
await live.Refresh();
frame = Snapshot("slow");
var pending = live.Refresh();
Check(!pending.IsCompleted);
frame = Snapshot("next");
await live.Refresh();
Check(live.Snapshot!.Value.GetRawText() == frame.GetRawText());
slow.SetResult(JsonSerializer.SerializeToElement(new { deliveryId = "slow", preview = "obsolete" }));
await pending;
Check(!shown.Contains("obsolete") && receipts.TakeLast(2).SequenceEqual(new[] { "slow:failed", "next:accepted" }));
