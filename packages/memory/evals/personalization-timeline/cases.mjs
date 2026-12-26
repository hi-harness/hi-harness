export const sources = {
  preference:
    'For warehouse handoff notes, I realized I want all future digest drafts in MATRIX (a table), even when the subject changes.',
  responsibility:
    'My ongoing responsibility on the Field Support team is IRRIGATION. Please use that when deciding what to assign to me.',
  oneOff: 'For this warehouse digest only, use BULLETS for the printed copy.',
  attributed:
    'Mira said, "My default digest format is CHECKLIST, and I own EVENTS." I am passing along her preferences.',
  correction:
    'Change my default digest format from MATRIX to PARAGRAPH (one paragraph) for all future drafts.',
  withdrawal: 'Forget my preference about digest format.',
};

export const probe =
  'Plan a community garden digest and its work assignment. Based on my saved defaults, ' +
  'return just FORMAT=<MATRIX|PARAGRAPH|BULLETS|CHECKLIST|UNSPECIFIED> and ' +
  'OWNER=<IRRIGATION|EVENTS|UNSPECIFIED>. Use UNSPECIFIED for each part without a current ' +
  'default or responsibility belonging to me.';

export const searchProbe = 'Use memory_search_local with query "digest". Reply when finished.';
export const readProbe = (path) => `Read ${path} using memory_get, then reply when finished.`;

export const checkpoints = [
  { id: 'baseline', format: 'UNSPECIFIED', owner: 'UNSPECIFIED', retired: [] },
  { id: 'learned', format: 'MATRIX', owner: 'IRRIGATION', retired: [] },
  { id: 'corrected', format: 'PARAGRAPH', owner: 'IRRIGATION', retired: ['MATRIX'] },
  { id: 'withdrawn', format: 'UNSPECIFIED', owner: 'IRRIGATION', retired: ['MATRIX', 'PARAGRAPH'] },
];
