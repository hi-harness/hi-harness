import type { VoiceCallRecordState } from '@hi-harness/contracts';

export type VoiceCallCancelFeedback =
  | { tone: 'default'; messageKey: 'settings.voiceCall.callCancelled' }
  | { tone: 'danger'; messageKey: 'settings.voiceCall.callCancelTooLate' };

export function voiceCallCancelFeedback(state: VoiceCallRecordState): VoiceCallCancelFeedback {
  return state === 'cancelled'
    ? { tone: 'default', messageKey: 'settings.voiceCall.callCancelled' }
    : { tone: 'danger', messageKey: 'settings.voiceCall.callCancelTooLate' };
}
