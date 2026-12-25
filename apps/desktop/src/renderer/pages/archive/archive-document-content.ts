const languageLine = /^<!-- hh:communication-language --> [^\r\n]*(?:\r?\n|$)/gm;
const managedBlock = /<!-- hh-memory:start -->[\s\S]*?<!-- hh-memory:end -->/;

function removeProfileScaffold(text: string, template: string) {
  const [title, ...templateLines] = template.trim().split(/\r?\n/);
  const [firstLine, ...lines] = text.trimStart().split(/\r?\n/);
  if (firstLine !== title) return text;

  // Keep custom Markdown and fields with a value. Only remove exact lines from the seed.
  const emptyFields = new Set(templateLines.filter((line) => /^(?:> |- )/.test(line)));
  const emptyHeadings = new Set(templateLines.filter((line) => line.startsWith('## ')));
  return lines
    .filter((line) => !emptyFields.has(line.trimEnd()))
    .join('\n')
    .split(/(?=^#{1,6}\s)/m)
    .filter((section) => !emptyHeadings.has(section.trim()))
    .join('')
    .trim();
}

export function archiveDocumentContent(file: 'agent' | 'user', text: string, userTemplate: string) {
  const language = file === 'user' ? text.match(languageLine) : undefined;
  const profile = language ? text.replace(languageLine, '') : text;
  const managed = file === 'user' ? managedBlock.exec(profile) : null;
  const preferences = managed?.[0]
    ?.replace(/<!-- hh-memory:(?:start|end) -->/g, '')
    .replace(/(?:[ \t]*\[偏好 Wiki\]\(<[^>\n]+>\)|（\[详情\]\(<[^>\n]+>\)）)$/gm, '')
    .trim();
  // Remove the seed before inserting the generated headings, so an empty
  // template section never becomes the parent of a learned preference.
  const manual =
    file === 'user'
      ? removeProfileScaffold(
          managed ? profile.slice(0, managed.index).trimEnd() : profile,
          userTemplate,
        )
      : profile;
  const suffix = managed ? profile.slice(managed.index + managed[0].length).trimStart() : '';
  const editable = managed ? [manual, preferences, suffix].filter(Boolean).join('\n\n') : manual;
  const prose = manual.replace(/^\s*# [^\n]+(?:\n|$)/, '');
  const summary = [preferences, prose.trim(), suffix]
    .filter(Boolean)
    .join('\n\n')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !/^#{1,6}\s/.test(line))
    ?.replace(/^(?:[-*+]|>)\s+/, '');
  return {
    editable,
    maxLength: 8000 - (language?.[0]?.length ?? 0),
    summary: preferences ? summary?.replace(/^\*\*(.+?)\*\*：/, '$1：') : summary,
  };
}
