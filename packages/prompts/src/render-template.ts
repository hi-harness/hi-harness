// Replace once: user text can itself contain placeholders or replacement tokens.
export function renderTemplate(template: string, variables: Readonly<Record<string, string>>) {
  return template.replace(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g, (_match, name: string) => {
    const value = variables[name];
    if (value === undefined) throw new Error('Unknown prompt variable: ' + name);
    return value;
  });
}
