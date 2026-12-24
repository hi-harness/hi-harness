import type { MobileMessageKey } from '../../i18n/locale';

export interface ComposerActionInput {
  readonly text: string;
  readonly isRunning: boolean;
  readonly hasAttachments: boolean;
  readonly hasReferences: boolean;
  readonly hasQuote?: boolean;
  readonly uploading: boolean;
  readonly offline: boolean;
  readonly submitting?: boolean;
}

export interface ComposerActionDecision {
  readonly kind: 'send' | 'steer' | 'stop' | 'disabled';
  readonly disabled: boolean;
  readonly icon: 'arrow-up' | 'stop';
  readonly labelKey: MobileMessageKey;
  readonly blockedReasonKey?: MobileMessageKey | undefined;
}

/**
 * Single source of truth driving the Composer primary button's icon, accessibility label,
 * disabled state, inline hint, and click handler (UI-02).
 *
 * Guarantees the displayed action and invoked handler can never diverge—in particular, when a
 * run is active and the user has attached files or history references, the button stays Stop
 * (never silently calling sendMessage) and explains that steering only accepts plain text.
 */
export function resolveComposerAction(input: ComposerActionInput): ComposerActionDecision {
  const hasText = input.text.trim().length > 0;
  const hasRichPayload = input.hasAttachments || input.hasReferences || input.hasQuote;

  if (input.offline || input.submitting) {
    return {
      kind: 'disabled',
      disabled: true,
      icon: input.isRunning && !hasText ? 'stop' : 'arrow-up',
      labelKey: input.isRunning && !hasText ? 'chat.action.stop' : 'chat.action.send',
    };
  }

  if (input.isRunning) {
    if (hasRichPayload) {
      return {
        kind: 'stop',
        disabled: input.uploading,
        icon: 'stop',
        labelKey: 'chat.action.stop',
        blockedReasonKey: 'chat.steerTextOnlyHint',
      };
    }
    if (input.uploading) {
      return {
        kind: 'disabled',
        disabled: true,
        icon: 'stop',
        labelKey: 'chat.action.stop',
      };
    }
    if (hasText) {
      return {
        kind: 'steer',
        disabled: false,
        icon: 'arrow-up',
        labelKey: 'chat.action.steer',
      };
    }
    return {
      kind: 'stop',
      disabled: false,
      icon: 'stop',
      labelKey: 'chat.action.stop',
    };
  }

  // Idle conversation
  if (input.uploading) {
    return {
      kind: 'disabled',
      disabled: true,
      icon: 'arrow-up',
      labelKey: 'chat.action.send',
    };
  }

  if (hasText || input.hasAttachments) {
    return {
      kind: 'send',
      disabled: false,
      icon: 'arrow-up',
      labelKey: 'chat.action.send',
    };
  }

  return {
    kind: 'disabled',
    disabled: true,
    icon: 'arrow-up',
    labelKey: 'chat.action.send',
  };
}
