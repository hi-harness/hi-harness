using System;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.Json;

namespace HH.Desktop.Windows;

internal sealed record PetApproval(string ConversationId, string RunId, string ApprovalId)
{
    internal string Path => $"/hh-api/v1/chat/conversations/{ConversationId}/approvals";
    internal string Lookup => Path + "?runId=" + RunId;
    internal object AllowOnce => new { runId = RunId, approvalId = ApprovalId, decision = "allow" };

    private static string? Text(JsonElement item, string key) =>
        item.ValueKind == JsonValueKind.Object && item.TryGetProperty(key, out var value) &&
        value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    internal static PetApproval? FromItem(JsonElement item)
    {
        static bool SafeId(string id) => id.Length > 0 && id.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-');
        if (Text(item, "kind") != "approval" || !item.TryGetProperty("requiresAction", out var action) ||
            action.ValueKind != JsonValueKind.True || Text(item, "approvalId") is not { Length: > 0 } approval ||
            Text(item, "conversationId") is not { } conversation || !SafeId(conversation) ||
            Text(item, "runId") is not { } run || !SafeId(run)) return null;
        return new(conversation, run, approval);
    }

    internal static string Source(JsonElement item, bool english)
    {
        item.TryGetProperty("presentation", out var copy);
        var name = Text(copy, "conversationTitle");
        var suffix = string.IsNullOrEmpty(name) ? "" : (english ? ": " : "：") + name;
        return Text(copy, "source") switch {
            "side" => (english ? "Side chat" : "旁聊") + suffix,
            "goal" => (english ? "Goal" : "目标") + suffix,
            "main" => english ? "Main Chat" : "主聊",
            _ => Text(item, "sourceLabel") ?? (item.TryGetProperty("goalId", out _) ? "Goal" : english ? "Main Chat" : "主聊")
        };
    }

    // Match CompanionItem.confirmationContext. Only offer a decision for a fully displayed request.
    internal string? Context(JsonElement result, bool english)
    {
        if (Text(result, "runId") != RunId || !result.TryGetProperty("requests", out var requests) ||
            requests.ValueKind != JsonValueKind.Array) return null;
        var request = requests.EnumerateArray().FirstOrDefault(r => Text(r, "id") == ApprovalId);
        if (Text(request, "scope") != "run" || Text(request, "source") != "native" ||
            Text(request, "continuation") != "same-run" || !request.TryGetProperty("details", out var details) ||
            details.ValueKind != JsonValueKind.Object) return null;

        string? ShortText(string key)
        {
            var text = Text(details, key);
            if (string.IsNullOrWhiteSpace(text) || Encoding.UTF8.GetByteCount(text) > 160) return null;
            foreach (var rune in text.EnumerateRunes())
                if (Rune.GetUnicodeCategory(rune) is UnicodeCategory.Control or UnicodeCategory.Format
                    or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator) return null;
            return text;
        }
        switch (Text(request, "kind"))
        {
            case "command":
                if (details.EnumerateObject().Any(p => p.Name is not ("command" or "cwd" or "reason")) ||
                    ShortText("command") is not { } command) return null;
                var context = (english ? "Run command: " : "执行命令：") + command;
                if (details.TryGetProperty("cwd", out _)) {
                    if (ShortText("cwd") is not { } cwd) return null;
                    context += (english ? "\nDirectory: " : "\n目录：") + cwd;
                }
                if (details.TryGetProperty("reason", out _)) {
                    if (ShortText("reason") is not { } reason) return null;
                    context += (english ? "\nReason: " : "\n原因：") + reason;
                }
                return new StringInfo(context).LengthInTextElements <= 200 ? context : null;
            case "tool":
                if (details.EnumerateObject().Any(p => p.Name is not ("operation" or "server" or "appId" or "appName" or "persistable")) ||
                    Text(details, "operation") != "computer-use" || ShortText("server") == null ||
                    !details.TryGetProperty("persistable", out var persistable) ||
                    persistable.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
                    ShortText("appName") is not { } app || ShortText("appId") is not { } id) return null;
                return english ? $"Allow viewing and controlling {app} ({id}) until this run ends" :
                    $"允许查看和操作 {app}（{id}），直至本次执行结束";
            default: return null;
        }
    }
}
