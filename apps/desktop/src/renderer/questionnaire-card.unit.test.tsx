import assert from 'node:assert/strict';
import test from 'node:test';
import {
  questionnaireSchema,
  questionnaireReady,
  initialQuestionnaireDrafts,
} from './questionnaire-card.js';
test('choosing Other requires a written answer until the option is cleared or the question is skipped', () => {
  const form = questionnaireSchema.parse({
    title: 'Preferences',
    questions: [
      {
        title: 'Options',
        type: 'multiple_choice',
        options: ['A', 'B'],
        allowOther: true,
        skippable: true,
      },
    ],
  });
  const drafts = initialQuestionnaireDrafts(form);
  const draft = drafts[0]!;
  draft.selected = [1];
  assert.equal(questionnaireReady(form, drafts), true);
  draft.other = ' ';
  assert.equal(questionnaireReady(form, drafts), false);
  draft.skipped = true;
  assert.equal(questionnaireReady(form, drafts), true);
  draft.skipped = false;
  draft.other = 'C';
  assert.equal(questionnaireReady(form, drafts), true);
  draft.other = undefined;
  assert.equal(questionnaireReady(form, drafts), true);
});
