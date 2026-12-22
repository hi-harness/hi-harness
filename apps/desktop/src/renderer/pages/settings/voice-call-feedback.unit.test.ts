import assert from 'node:assert/strict';
import test from 'node:test';
import { voiceCallRecordStates } from '@hi-harness/contracts';
import { voiceCallCancelFeedback } from './voice-call-feedback.js';

test('cancel feedback reports success only when the service returned a cancelled record', () => {
  for (const state of voiceCallRecordStates) {
    const feedback = voiceCallCancelFeedback(state);
    if (state === 'cancelled') {
      assert.deepEqual(feedback, {
        tone: 'default',
        messageKey: 'settings.voiceCall.callCancelled',
      });
    } else {
      assert.deepEqual(feedback, {
        tone: 'danger',
        messageKey: 'settings.voiceCall.callCancelTooLate',
      });
    }
  }
});

test('calls already dialing or placed report that cancellation was too late', () => {
  for (const state of ['dialing', 'placed', 'answered'] as const) {
    assert.equal(voiceCallCancelFeedback(state).messageKey, 'settings.voiceCall.callCancelTooLate');
  }
});
