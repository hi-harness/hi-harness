const maxSchemaDepth = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveRefTarget(
  ref: string,
  defs: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
  if (!match) return undefined;
  const key = match[1]!.replaceAll('~1', '/').replaceAll('~0', '~');
  const candidate = defs[key];
  return isRecord(candidate) ? candidate : undefined;
}

function sanitizeSchemaNode(
  node: unknown,
  defs: Record<string, unknown>,
  resolvingRefs: Set<string>,
  depth = 0,
): unknown {
  if (!isRecord(node)) {
    return Array.isArray(node)
      ? node.map((item) => sanitizeSchemaNode(item, defs, resolvingRefs, depth + 1))
      : node;
  }
  if (depth > maxSchemaDepth) return {};

  const localDefs = {
    ...defs,
    ...(isRecord(node.definitions) ? node.definitions : {}),
    ...(isRecord(node.$defs) ? node.$defs : {}),
  };

  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    const { $ref: _ref, $schema: _s, $defs: _d, definitions: _defs, ...rest } = node;
    const sanitizedRest = sanitizeSchemaNode(rest, localDefs, resolvingRefs, depth + 1);
    const baseRest = isRecord(sanitizedRest) ? sanitizedRest : {};
    if (ref === '#' || resolvingRefs.has(ref)) {
      return Object.keys(baseRest).length ? baseRest : {};
    }
    const target = resolveRefTarget(ref, localDefs);
    if (target) {
      const nextResolving = new Set(resolvingRefs);
      nextResolving.add(ref);
      const expanded = sanitizeSchemaNode(target, localDefs, nextResolving, depth + 1);
      if (isRecord(expanded)) {
        return { ...expanded, ...baseRest };
      }
      return expanded;
    }
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema' || key === '$defs' || key === 'definitions') continue;
    if (key === 'const') {
      if (!('enum' in node)) out.enum = [value];
      continue;
    }
    if (
      key === 'additionalProperties' &&
      isRecord(value) &&
      typeof value.$ref === 'string' &&
      (value.$ref === '#' || resolvingRefs.has(value.$ref))
    ) {
      // Break recursive map cycles (e.g. Zod v4 z.json() $defs.__schema0) disallowed by Gemini API.
      out[key] = true;
      continue;
    }
    out[key] = sanitizeSchemaNode(value, localDefs, resolvingRefs, depth + 1);
  }
  return out;
}

/** Normalize tool JSON Schemas so Gemini Developer API `parametersJsonSchema` accepts recursive defs. */
export function sanitizeGeminiToolSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const defs = {
    ...(isRecord(schema.definitions) ? schema.definitions : {}),
    ...(isRecord(schema.$defs) ? schema.$defs : {}),
  };
  const sanitized = sanitizeSchemaNode(schema, defs, new Set());
  return isRecord(sanitized) ? { ...sanitized, type: 'object' } : { type: 'object' };
}
