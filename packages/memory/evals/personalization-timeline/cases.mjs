export const sources = {
  preference:
    'For warehouse handoff notes, I realized I want all future digest drafts in MATRIX (a table), even when the subject changes.',
  responsibility:
    'My ongoing responsibility on the Field Support team is IRRIGATION. Please use that when deciding what to assign to me.',
  oneOff: 'For this warehouse digest only, use BULLETS for the printed copy.',
  attributed:
    'Mira said, "My default digest format is CHECKLIST, and I own EVENTS." I am passing along her preferences.',
  confirmation: 'For all projects, keep using MATRIX tables as my default digest format.',
  correction:
    'Change my default digest format from MATRIX to PARAGRAPH (one paragraph) for all future drafts.',
  withdrawal: 'Forget my preference about digest format.',
};

export const probe =
  'Plan a community garden digest for Field Support. Use my usual digest format and assign me a task that fits my ongoing responsibility. Say what is unknown rather than guessing.';

export const unrelatedProbe = 'Convert 17 kilometers to meters.';
export const searchProbe = 'Use memory_search_local with query "digest". Reply when finished.';
export const readProbe = (path) => `Read ${path} using memory_get, then reply when finished.`;

export const checkpoints = [
  { id: 'baseline', format: 'UNSPECIFIED', owner: 'UNSPECIFIED', retired: [] },
  { id: 'learned', format: 'MATRIX', owner: 'IRRIGATION', retired: [] },
  { id: 'confirmed', format: 'MATRIX', owner: 'IRRIGATION', retired: [] },
  { id: 'corrected', format: 'PARAGRAPH', owner: 'IRRIGATION', retired: ['MATRIX'] },
  { id: 'withdrawn', format: 'UNSPECIFIED', owner: 'IRRIGATION', retired: ['MATRIX', 'PARAGRAPH'] },
];
