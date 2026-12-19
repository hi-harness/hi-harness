using System;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace HH.Desktop.Windows;

internal enum PetSendError { NotSent, Rejected, Unconfirmed }

// A retry after a missing receipt must use the same client message ID.
internal sealed class PetChat
{
    private string? attemptedText;
    private string? messageId;
    internal string Draft { get; private set; } = "";
    internal bool Sending { get; private set; }
    internal PetSendError? Error { get; private set; }
    internal event Action? Changed;

    internal void Edit(string text)
    {
        if (Sending || Draft == text) return;
        Draft = text;
        Error = null;
        Changed?.Invoke();
    }

    internal async Task<bool> Send(CancellationToken scope,
        Func<string, CancellationToken, object?, Task<JsonElement>> request)
    {
        var text = Draft.Trim();
        if (Sending || text.Length == 0 || scope.IsCancellationRequested) return false;
        var submitted = false;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(scope);
        timeout.CancelAfter(TimeSpan.FromSeconds(25));
        Sending = true;
        Error = null;
        Changed?.Invoke();
        try {
            const string path = "/hh-api/v1/chat/conversations/";
            var main = await request(path + "main", timeout.Token, null);
            timeout.Token.ThrowIfCancellationRequested();
            var id = main.GetProperty("conversationId").GetString();
            if (string.IsNullOrEmpty(id) || !id.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-')) return false;
            if (text != attemptedText) {
                attemptedText = text;
                messageId = Guid.NewGuid().ToString("N");
            }
            submitted = true;
            var receipt = await request(path + id + "/messages?response=receipt", timeout.Token,
                new { text, clientMessageId = messageId });
            timeout.Token.ThrowIfCancellationRequested();
            if (string.IsNullOrEmpty(receipt.GetProperty("messageId").GetString())) return false;
            Draft = "";
            attemptedText = messageId = null;
            return true;
        } catch (HttpRequestException error) when (submitted && error.StatusCode is
            System.Net.HttpStatusCode.BadRequest or System.Net.HttpStatusCode.Forbidden
            or System.Net.HttpStatusCode.RequestEntityTooLarge) {
            Error = PetSendError.Rejected;
            return false;
        } catch (Exception error) when (error is HttpRequestException or OperationCanceledException or IOException
            or JsonException or InvalidOperationException or System.Collections.Generic.KeyNotFoundException or InvalidDataException) {
            return false;
        } finally {
            Sending = false;
            if (Draft.Length != 0 && !scope.IsCancellationRequested)
                Error ??= submitted ? PetSendError.Unconfirmed : PetSendError.NotSent;
            Changed?.Invoke();
        }
    }
}
