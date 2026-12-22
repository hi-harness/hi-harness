using System;
using System.Linq;
using System.Collections.Generic;
using System.Text.Json;
using HH.Desktop.Windows;

static void Check(bool condition) { if (!condition) throw new Exception("Unexpected pet bubble policy"); }
var history = new PetBubble.History();
static JsonElement Snapshot(params object[] items) => JsonSerializer.SerializeToElement(new { items });
var old = new { key = "old", kind = "result", requiresAction = false, createdAt = DateTimeOffset.UnixEpoch };
Check(history.Receive(Snapshot(old)).Count == 0);
var time = DateTimeOffset.UnixEpoch.AddMinutes(2);
var items = JsonSerializer.SerializeToElement(new object[] {
    old,
    new { key = "short", kind = "result", requiresAction = false, createdAt = time, systemNotification = false },
    new { key = "read", kind = "result", requiresAction = false, createdAt = time, seen = true },
    new { key = "pending", kind = "approval", requiresAction = true, systemNotification = true },
    new { key = "quiet", kind = "approval", requiresAction = true, systemNotification = false },
    new { key = "claimed", kind = "result", requiresAction = false, createdAt = time, outputRequestId = "r1", outputChannels = new[] { "companion_bubble" } },
    new { key = "toast", kind = "result", requiresAction = false, createdAt = time, outputRequestId = "r2", outputChannels = new[] { "desktop_notification" } },
    new { key = "withdrawn", kind = "result", requiresAction = false, createdAt = time, outputChannels = Array.Empty<string>() }
});
var eligible = items.EnumerateArray().Where(PetBubble.Eligible).ToArray();
Check(eligible.Length == 4);
var local = history.Receive(Snapshot(items.EnumerateArray().Cast<object>().ToArray()));
Check(local.Select(i => i.GetProperty("key").GetString()).SequenceEqual(new[] { "short", "pending" }));

var silent = new PetBubble.History();
silent.Receive(Snapshot());
Check(silent.Receive(Snapshot(local[0], local[1]), notify: false).Count == 0);
Check(silent.Receive(Snapshot(local[0], local[1])).Count == 0);
var later = new { key = "new", kind = "result", requiresAction = false, createdAt = time.AddSeconds(1) };
Check(silent.Receive(Snapshot(local[0], local[1], later)).Single().GetProperty("key").GetString() == "new");

var reply = JsonSerializer.SerializeToElement(new {
    kind = "result", summary = "Line 1\nLine 2",
    presentation = new { source = "side", conversationTitle = "  检查链接\n可访问性  " }
});
Check(PetBubble.ReplyDetails(reply, true, "  New\n text   ", "Result ready") == ("检查链接 可访问性", "New text"));
Check(PetBubble.ReplyDetails(reply, true, null, "Result ready").Summary == "Line 1 Line 2");
Check(PetBubble.ReplyDetails(reply, false, "private", "Result ready") == ("", ""));
Check(PetBubble.ReplyDetails(local.Last(), true, "private", "Approval") == ("", ""));
var main = JsonSerializer.SerializeToElement(new { kind = "result", summary = "   ", presentation = new { source = "main" } });
Check(PetBubble.ReplyDetails(main, true, null, "Reply ready") == ("", ""));
Check(PetBubble.ReplyDetails(main, true, "New text", "Reply ready") == ("", "New text"));
Check(PetBubble.ReplyDetails(main, false, "private", "Reply ready") == ("", ""));
var legacy = JsonSerializer.SerializeToElement(new { kind = "result", summary = "主聊原文" });
Check(PetBubble.ReplyDetails(legacy, true, null, "主聊") == ("", "主聊原文"));
Check(PetBubble.ReplyDetails(legacy, true, null, "Custom title") == ("", "主聊原文"));
var goal = JsonSerializer.SerializeToElement(new { kind = "result", summary = "text", goalId = "goal" });
Check(PetBubble.ReplyDetails(goal, true, null, "Main Chat") == ("Main Chat", "text"));
var side = JsonSerializer.SerializeToElement(new { kind = "result", summary = "text", conversationPurpose = "history" });
Check(PetBubble.ReplyDetails(side, true, null, "Main Chat") == ("Main Chat", "text"));
Check(PetBubble.ReplyDetails(reply, true, new string('x', 200), "Result ready").Summary.Length == 120);

// Late claims must not replace the latest reply or pair its preview with another item.
var first = JsonSerializer.SerializeToElement(old);
var newest = JsonSerializer.SerializeToElement(old with { key = "newest", createdAt = old.createdAt.AddMilliseconds(1) });
var delayed = JsonSerializer.SerializeToElement(new {
    key = "delayed", requiresAction = false, createdAt = "1970-01-01T07:59:59+08:00", outputRequestId = "claim"
});
var reminders = new OrderedDictionary<string, (JsonElement Item, string? Preview)> {
    ["first"] = (first, null), ["newest"] = (newest, "latest preview"), ["delayed"] = (delayed, "old preview")
};
Check(PetBubble.Lead(reminders.Values).Preview == "latest preview");
reminders.Remove("newest");
Check(PetBubble.Lead(reminders.Values).Item.Equals(first));
var tiedReply = JsonSerializer.SerializeToElement(old with { key = "tied" });
reminders["tied"] = (tiedReply, "later arrival");
Check(PetBubble.Lead(reminders.Values).Preview == "later arrival");
var urgent = JsonSerializer.SerializeToElement(new { requiresAction = true, createdAt = old.createdAt });
reminders["approval"] = (urgent, null);
reminders["newest"] = (newest, "latest preview");
Check(PetBubble.Lead(reminders.Values).Item.Equals(urgent));
reminders.Remove("approval");
Check(PetBubble.Lead(reminders.Values).Preview == "latest preview");

var backfilled = old with { key = "backfill", createdAt = time.AddMinutes(-1) };
var next = old with { key = "next", createdAt = time.AddMinutes(1) };
Check(history.Receive(Snapshot(backfilled)).Count == 0);
Check(history.Receive(Snapshot(next, local.First(), old)).Single().GetProperty("key").GetString() == "next");
Check(history.Receive(Snapshot(next)).Count == 0);

Check(history.Receive(Snapshot(next with { createdAt = time.AddMinutes(2) })).Count == 0);
var tied = next with { key = "tied", createdAt = time.AddMinutes(2) };
Check(history.Receive(Snapshot(tied)).Count == 1);
Check(history.Receive(Snapshot(next with { createdAt = time.AddMinutes(2) })).Count == 0);

var consumed = JsonSerializer.SerializeToElement(new {
    key = "output:claimed", kind = "result", requiresAction = false, outputRequestId = "claimed",
    outputChannels = Array.Empty<string>(), systemNotification = false
});
Check(!PetBubble.Eligible(consumed) && PetBubble.CanDisplay(consumed));
var read = JsonSerializer.SerializeToElement(new { key = "read", kind = "result", requiresAction = false, seen = true });
Check(PetSnapshot.IsResultRead(read) && !PetBubble.CanDisplay(read));
var action = JsonSerializer.SerializeToElement(new { key = "request", kind = "approval", requiresAction = true, seen = true });
Check(!PetSnapshot.IsResultRead(action, ["request"]) && !PetBubble.CanDisplay(action));
Check(PetBubble.Retains(consumed, consumed));
var replacement = JsonSerializer.SerializeToElement(new {
    key = "output:claimed", kind = "result", requiresAction = false, outputRequestId = "different"
});
Check(!PetBubble.Retains(consumed, replacement));

// Batch membership, order and claimed previews survive a single refresh.
var batch = new OrderedDictionary<string, (JsonElement Item, string? Preview)> {
    ["output:claimed"] = (consumed, "claimed preview"), ["old"] = (JsonSerializer.SerializeToElement(old), null)
};
Check(PetBubble.UpdateReminders(batch, Snapshot(consumed, local[0], local[1]), local, _ => false));
Check(batch.Keys.SequenceEqual(new[] { "output:claimed", "short", "pending" }));
Check(batch["output:claimed"].Preview == "claimed preview");
Check(!PetBubble.UpdateReminders(batch, Snapshot(local[0], replacement), [],
    item => PetSnapshot.IsResultRead(item, ["short"])));
Check(batch.Count == 0);
Check(!PetBubble.UpdateReminders(batch, Snapshot(local[0]), [local[0]], _ => true));
Check(batch.Count == 0);
