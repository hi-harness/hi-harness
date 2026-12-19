using System;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using HH.Desktop.Windows;

static void Check(bool condition) { if (!condition) throw new Exception("Pet chat check failed"); }
var chat = new PetChat();
var ready = new TaskCompletionSource();
var attempts = new System.Collections.Generic.List<string>();
async Task<JsonElement> Request(string path, CancellationToken token, object? body)
{
    if (body == null) {
        Check(path == "/hh-api/v1/chat/conversations/main");
        await ready.Task;
        return JsonSerializer.SerializeToElement(new { conversationId = "main_1" });
    }
    Check(path == "/hh-api/v1/chat/conversations/main_1/messages?response=receipt");
    var json = JsonSerializer.SerializeToElement(body);
    Check(json.GetProperty("text").GetString() == "你好 / hello");
    attempts.Add(json.GetProperty("clientMessageId").GetString()!);
    return attempts.Count == 1 ? JsonSerializer.SerializeToElement(new { }) :
        JsonSerializer.SerializeToElement(new { messageId = "ok" });
}

const string text = "  你好 / hello ";
chat.Edit("  ");
Check(!await chat.Send(default, Request));
chat.Edit(text);
var previousUpdates = 0;
void PreviousWindow() => previousUpdates++;
chat.Changed += PreviousWindow;
var pending = chat.Send(default, Request);
Check(chat.Sending && previousUpdates == 1);
Check(!await chat.Send(default, Request));
chat.Changed -= PreviousWindow;
var reopened = new System.Collections.Generic.List<(string, bool, bool)>();
void NewWindow() => reopened.Add((chat.Draft, chat.Sending, chat.Error == PetSendError.Unconfirmed));
chat.Changed += NewWindow;
NewWindow();
chat.Edit("not editable while sending");
ready.SetResult();
Check(!await pending && !chat.Sending);
Check(previousUpdates == 1 && reopened.Count == 2);
Check(reopened[0] == (text, true, false) && reopened[1] == (text, false, true));
Check(await chat.Send(default, Request));
Check(reopened[^1] == ("", false, false));
chat.Edit(text);
Check(await chat.Send(default, Request));
Check(attempts.Count == 3 && attempts[0] == attempts[1] && attempts[1] != attempts[2]);
using var scope = new CancellationTokenSource();
chat.Edit(text);
Check(!await chat.Send(scope.Token, (path, token, body) => {
    Check(body == null);
    scope.Cancel();
    return Task.FromResult(JsonSerializer.SerializeToElement(new { conversationId = "old" }));
}));
Check(chat.Error == null && chat.Draft == text);
Check(!await chat.Send(default, (path, token, body) => {
    Check(body == null);
    return Task.FromResult(JsonSerializer.SerializeToElement(new { conversationId = "../other" }));
}));
Check(chat.Error == PetSendError.NotSent && chat.Draft == text);
Check(!await chat.Send(default, (_, _, _) => throw new System.Net.Http.HttpRequestException()));
Check(chat.Error == PetSendError.NotSent && chat.Draft == text);
Check(!await chat.Send(default, (_, _, body) => body == null
    ? Task.FromResult(JsonSerializer.SerializeToElement(new { conversationId = "main_1" }))
    : throw new System.Net.Http.HttpRequestException("rejected", null, System.Net.HttpStatusCode.BadRequest)));
Check(chat.Error == PetSendError.Rejected && chat.Draft == text);
chat.Edit("corrected");
Check(chat.Error == null);
