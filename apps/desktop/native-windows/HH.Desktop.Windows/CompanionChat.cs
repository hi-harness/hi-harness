using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace HH.Desktop.Windows;

internal sealed partial class CompanionWindow
{
    private readonly TextBox draft = new() {
        BorderThickness = new Thickness(0), Background = Brushes.Transparent, Foreground = PanelInk,
        FontSize = 13, VerticalContentAlignment = VerticalAlignment.Center
    };
    private readonly Button openChat = PanelButton("\uE8F2", 30, 32);
    private readonly Button sendChat = PanelButton("↑", 30, 32);
    private readonly TextBlock hint = PanelText("", 13, FontWeights.Normal, PanelMuted);
    private readonly TextBlock sendStatus = PanelText("", 11, FontWeights.Normal, Brushes.Firebrick);
    private PetChat? composer;

    private StackPanel BuildComposer()
    {
        var row = new DockPanel();
        openChat.FontFamily = new FontFamily("Segoe MDL2 Assets");
        openChat.FontSize = 14;
        openChat.Click += (_, _) => { panel.IsOpen = false; OpenMainWindow(PetPage.MainChat); };
        sendChat.Click += (_, _) => SubmitChat();
        DockPanel.SetDock(sendChat, Dock.Right);
        row.Children.Add(openChat);
        row.Children.Add(sendChat);
        hint.IsHitTestVisible = false;
        hint.TextWrapping = TextWrapping.NoWrap;
        hint.TextTrimming = TextTrimming.CharacterEllipsis;
        hint.Margin = new Thickness(3, 0, 0, 0);
        row.Children.Add(new Grid { Children = { hint, draft } });
        draft.PreviewMouseDown += (_, _) => {
            // The pet normally declines WM_MOUSEACTIVATE. Only text entry needs keyboard focus.
            if (!IsActive) Activate();
        };
        draft.TextChanged += (_, _) => composer?.Edit(draft.Text);
        draft.KeyDown += (_, e) => {
            if (e.Key != Key.Enter || Keyboard.Modifiers != ModifierKeys.None) return;
            e.Handled = true;
            SubmitChat();
        };
        sendStatus.TextWrapping = TextWrapping.Wrap;
        sendStatus.Visibility = Visibility.Collapsed;
        sendStatus.Margin = new Thickness(5, 0, 5, 6);
        return new StackPanel {
            Margin = new Thickness(22, 9, 22, 20),
            Children = { sendStatus, new Border { Child = row, Background = PanelWhite, BorderBrush = PanelLine,
                BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(14), Padding = new Thickness(6, 5, 6, 5) } }
        };
    }

    private void BindComposer(PetChat? chat)
    {
        if (composer != null) composer.Changed -= RefreshSend;
        composer = chat;
        if (composer != null) composer.Changed += RefreshSend;
        // Undo history must not survive an account switch.
        draft.IsUndoEnabled = false;
        RefreshSend();
        draft.IsUndoEnabled = true;
    }

    private void RefreshComposer(string name)
    {
        hint.Text = string.Format(main.PetText("pet.chatWith"), name);
        AutomationProperties.SetName(draft, hint.Text);
        AutomationProperties.SetName(openChat, main.PetText("pet.open"));
        openChat.ToolTip = main.PetText("pet.open");
        AutomationProperties.SetName(sendChat, main.PetText("pet.send"));
        sendChat.ToolTip = main.PetText("pet.send");
        RefreshSend();
    }

    private void RefreshSend()
    {
        var text = composer?.Draft ?? "";
        if (draft.Text != text) draft.Text = text;
        sendStatus.Text = composer?.Error switch {
            PetSendError.NotSent => main.PetText("pet.sendNotSent"),
            PetSendError.Rejected => main.PetText("pet.sendRejected"),
            PetSendError.Unconfirmed => main.PetText("pet.sendUnconfirmed"),
            _ => ""
        };
        sendStatus.Visibility = sendStatus.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        hint.Visibility = text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        draft.IsEnabled = composer is { Sending: false } && pets.Identity != null;
        sendChat.IsEnabled = draft.IsEnabled && !string.IsNullOrWhiteSpace(draft.Text);
        sendChat.Content = composer?.Sending == true ? "…" : "↑";
        sendChat.Foreground = sendChat.IsEnabled ? Brushes.RoyalBlue : PanelMuted;
    }

    private async void SubmitChat()
    {
        if (pets.Identity is not { } expected || !sendChat.IsEnabled || composer != pets.Chat) return;
        var chat = composer;
        if (await pets.SendChat(expected) && chat == composer && panel.IsOpen && !panel.StaysOpen)
            draft.Focus();
    }

    private readonly Popup bubble = new() {
        Placement = PlacementMode.Top, VerticalOffset = -6, StaysOpen = true, AllowsTransparency = true
    };
    private readonly DispatcherTimer timeout = new() { Interval = TimeSpan.FromSeconds(12) };
    private readonly Dictionary<string, (JsonElement Item, string? Preview)> reminders = new();
    private readonly TextBlock bubbleText = PanelText("", 13, FontWeights.Normal);
    private readonly TextBlock bubbleIcon = PanelText("", 11, FontWeights.Bold, Brushes.White);
    private readonly Border bubbleBadge = new() { Width = 16, Height = 16, CornerRadius = new CornerRadius(8) };
    private readonly Button closeBubble = PanelButton("×", 28, 32);

    private void SetupBubble(Grid anchor)
    {
        bubble.PlacementTarget = anchor;
        bubbleIcon.HorizontalAlignment = HorizontalAlignment.Center;
        bubbleBadge.Child = bubbleIcon;
        bubbleBadge.Margin = new Thickness(0, 1, 6, 0);
        bubbleBadge.VerticalAlignment = VerticalAlignment.Top;
        bubbleText.LineHeight = 18;
        bubbleText.LineStackingStrategy = LineStackingStrategy.BlockLineHeight;
        bubbleText.MaxHeight = 36;
        bubbleText.TextTrimming = TextTrimming.CharacterEllipsis;
        var message = PanelButton(new DockPanel { Width = 274, Children = { bubbleBadge, bubbleText } }, 280, 44);
        message.Click += (_, _) => {
            if (reminders.Count == 1 && pets.Identity is { } identity) {
                var item = reminders.First().Value.Item;
                DismissBubble();
                OpenMainWindow(PetPage.MainChat, item, identity);
            } else if (reminders.Count > 1) panel.IsOpen = true;
        };
        closeBubble.Click += (_, _) => DismissBubble();
        var card = new Border {
            Background = Brushes.White, BorderBrush = PanelLine, BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(26), Padding = new Thickness(12, 5, 8, 5), Margin = new Thickness(8),
            Child = new StackPanel { Orientation = Orientation.Horizontal, Children = { message, closeBubble } },
            Effect = new System.Windows.Media.Effects.DropShadowEffect { BlurRadius = 12, ShadowDepth = 2, Opacity = 0.16 }
        };
        bubble.Child = card;
        card.MouseEnter += (_, _) => timeout.Stop();
        card.MouseLeave += (_, _) => { if (bubble.IsOpen) timeout.Start(); };
        timeout.Tick += (_, _) => DismissBubble();
        LocationChanged += (_, _) => {
            if (!bubble.IsOpen) return;
            // WPF popups do not follow a moving placement target automatically.
            bubble.HorizontalOffset += 1;
            bubble.HorizontalOffset -= 1;
        };
    }

    private void DismissBubble()
    {
        timeout.Stop();
        bubble.IsOpen = false;
        reminders.Clear();
        bubbleText.Inlines.Clear();
    }

    internal bool ShowBubble(JsonElement item, string identity, string? preview)
    {
        if (!IsVisible || panel.IsOpen || main.IsMainForeground || pets.IsMuted || pets.Identity != identity ||
            pets.IsResultRead(item) || !PetBubble.Eligible(item)) return false;
        reminders[item.GetProperty("key").GetString()!] = (item, preview);
        RenderBubble();
        bubble.IsOpen = true;
        timeout.Stop();
        if (!bubble.Child.IsMouseOver) timeout.Start();
        return true;
    }

    private void RenderBubble()
    {
        var (item, preview) = reminders.Values.OrderByDescending(r => r.Item.GetProperty("requiresAction").GetBoolean()).First();
        var action = item.GetProperty("requiresAction").GetBoolean();
        var copy = PetBubble.ReplyDetails(item, pets.PreviewReplies, preview,
            InstalledRuntime.AttentionCopy(item, main.PetLanguage).Title);
        var title = reminders.Count > 1 ? string.Format(main.PetText("pet.newMessages"), reminders.Count) :
            copy.Title.Length > 0 || copy.Summary.Length > 0 ? copy.Title : main.PetText(action ? "pet.action" : "pet.newReply");
        var summary = copy.Summary.Length > 0 ? copy.Summary : main.PetText(reminders.Count > 1 ? "pet.viewMessages" : "pet.openConversation");
        bubbleBadge.Background = action ? Brushes.DarkOrange : Brushes.MediumSeaGreen;
        bubbleIcon.Text = action ? "!" : "✓";
        bubbleText.Inlines.Clear();
        if (title.Length == 0) {
            bubbleText.Inlines.Add(new Run(summary));
        } else {
            bubbleText.Inlines.Add(new Run(title) { FontWeight = FontWeights.SemiBold });
            bubbleText.Inlines.Add(new Run(" · " + summary) { Foreground = PanelMuted });
        }
        AutomationProperties.SetName(closeBubble, main.PetText("pet.closeBubble"));
    }

    private PetBubble.History bubbleHistory = new();

    private void UpdateBubble(JsonElement? next)
    {
        if (next == null) {
            bubbleHistory = new();
            DismissBubble();
            return;
        }
        var fresh = bubbleHistory.Receive(next.Value);
        if (main.IsMainForeground || panel.IsOpen || pets.IsMuted || pets.Identity is not { } identity) {
            DismissBubble();
            return;
        }
        var live = next.Value.GetProperty("items").EnumerateArray()
            .Where(i => PetBubble.Eligible(i) && !pets.IsResultRead(i)).ToArray();
        foreach (var key in reminders.Keys.ToArray())
            if (!live.Any(i => i.GetProperty("key").GetString() == key)) reminders.Remove(key);
        if (reminders.Count == 0) DismissBubble();
        else RenderBubble();
        foreach (var item in fresh) ShowBubble(item, identity, null);
    }
}
