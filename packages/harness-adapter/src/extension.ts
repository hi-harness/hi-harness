import addFormats from 'ajv-formats';
import { Observer } from './observation.js';
import { Ajv, type ValidateFunction, type ErrorObject } from 'ajv';
import { createHash } from 'node:crypto';
import type {
  Extension,
  HookEvent,
  HookName,
  Json,
  Observation,
  NativeSessionBindings,
  Tool,
  ToolContext,
} from './api.js';
export function createSchemaValidator(): Ajv {
  return addFormats.default(new Ajv({ strict: true, allErrors: true }));
}

/** Only schema-validation failures may expose their bounded, value-safe explanation. */
export class ToolInputError extends Error {}
export function toolFailureText(error: unknown): string {
  return error instanceof ToolInputError ? error.message : 'Tool rejected or failed';
}

function invalidToolInput(
  errors: readonly ErrorObject[],
  input: Json,
  schema: Record<string, Json>,
): ToolInputError {
  const details = errors.slice(0, 5).map((error) => {
    // schemaPath belongs to the mounted schema; instancePath and additionalProperty
    // may contain arbitrary caller-supplied keys, so never put those paths in text.
    const field = error.schemaPath
      .replace(/\/[^/]+$/, '')
      .replace(/^#\/properties\//, '')
      .replace(/\/properties\//g, '.')
      .slice(0, 120);
    const label = field === '#' ? 'input' : field;
    const limit = error.params['limit'];
    switch (error.keyword) {
      case 'maximum':
      case 'minimum':
      case 'exclusiveMaximum':
      case 'exclusiveMinimum': {
        const operator = {
          maximum: '<=',
          minimum: '>=',
          exclusiveMaximum: '<',
          exclusiveMinimum: '>',
        }[error.keyword];
        // Echo only a declared top-level numeric field, never a dynamic caller key.
        const segments = error.instancePath.split('/').slice(1);
        const key = segments[0]?.replace(/~1/g, '/').replace(/~0/g, '~');
        const properties = schema['properties'];
        const declared =
          segments.length === 1 &&
          key &&
          properties &&
          typeof properties === 'object' &&
          Object.hasOwn(properties, key);
        const actual =
          declared && input && typeof input === 'object'
            ? (input as Record<string, Json>)[key]
            : undefined;
        const received =
          typeof actual === 'number' &&
          Number.isFinite(actual) &&
          !/password|secret|token|authorization|credential|cookie|api.?key|private.?key|pin|otp/i.test(
            error.schemaPath + error.instancePath,
          )
            ? ` (received ${actual})`
            : '';
        return `${label} must be ${operator} ${limit}${received}`;
      }
      case 'type':
        return `${label} must have type ${error.params['type']}`;
      case 'required':
        return `${label} is missing required field ${String(error.params['missingProperty']).slice(0, 80)}`;
      case 'additionalProperties':
        return `${label} contains undeclared fields; use only the declared properties`;
      case 'minItems':
        return `${label} must contain at least ${limit} items`;
      case 'maxItems':
        return `${label} must contain at most ${limit} items`;
      case 'minLength':
        return `${label} must contain at least ${limit} characters`;
      case 'maxLength':
        return `${label} must contain at most ${limit} characters`;
      default:
        return `${label} does not satisfy the declared ${error.keyword} constraint`;
    }
  });
  return new ToolInputError(
    `Invalid tool input: ${details.join('; ') || 'must match the declared schema'}. Correct the arguments before retrying.`,
  );
}

/** `{ [key]: value }` when value is defined, for exactOptionalPropertyTypes. */
export const optional = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

/** Bound a tool input or output for traces; undefined when there is nothing to show. */
export function traceText(value: unknown, max = 16_000): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (!text?.trim()) return undefined;
  return text.length > max ? text.slice(0, max) + `…（已截断，共 ${text.length} 字符）` : text;
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
        .join(',') +
      '}'
    );
  return JSON.stringify(value) ?? 'null';
}

export function prepareExtension(
  extension: Extension,
  validators: WeakMap<Tool, ValidateFunction>,
  names: Set<string>,
  ajv: Ajv,
): Extension {
  if (!extension.id || !extension.version) throw new Error('Extension id and version required');
  const tools = extension.tools?.map((tool) => {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(tool.name) || names.has(tool.name))
      throw new Error('Invalid or conflicting tool name');
    names.add(tool.name);
    if (tool.inputSchema.type !== 'object' || typeof tool.execute !== 'function')
      throw new Error('Tool requires object schema and execute');
    const copy = Object.freeze({ ...tool, inputSchema: structuredClone(tool.inputSchema) });
    validators.set(copy, ajv.compile(copy.inputSchema));
    return copy;
  });
  return {
    id: extension.id,
    version: extension.version,
    ...(tools ? { tools } : {}),
    ...(extension.systemPrompt !== undefined ? { systemPrompt: extension.systemPrompt } : {}),
    ...(extension.hooks ? { hooks: { ...extension.hooks } } : {}),
  };
}
export async function invokeHooks(
  extensions: readonly Extension[],
  name: HookName,
  sessionId: string,
  tool: string | undefined,
  failed: () => void,
  origin: HookEvent['origin'] = 'control',
): Promise<void> {
  const event: HookEvent = Object.freeze({ origin, name, sessionId, ...(tool ? { tool } : {}) });
  for (const extension of extensions)
    try {
      await extension.hooks?.[name]?.(event);
    } catch (error) {
      if (name.endsWith('.before')) throw error;
      failed();
    }
}
export async function invokeTool(
  tool: Tool | undefined,
  input: Json,
  context: ToolContext,
  validators: WeakMap<Tool, ValidateFunction>,
  hook: (name: HookName, tool: string) => Promise<void>,
  beforeExecute?: () => void,
): Promise<Json> {
  try {
    if (!tool) throw new Error('Tool not mounted');
    if (!context.sessionId || !context.callId)
      throw new Error('Native session and tool call identity required');
    const validate = validators.get(tool)!;
    if (!validate(input)) throw invalidToolInput(validate.errors ?? [], input, tool.inputSchema);
    await hook('tool.before', tool.name);
    beforeExecute?.();
  } catch (cause) {
    // Remote adapters must distinguish rejection before execute from an uncertain side effect.
    throw Object.assign(
      cause instanceof ToolInputError
        ? cause
        : new Error(cause instanceof Error ? cause.message : String(cause), { cause }),
      {
        code: 'tool_not_executed',
      },
    );
  }
  const result = await tool.execute(input, context);
  await hook('tool.after', tool.name);
  return result;
}
/** A native plugin can use contributions without creating a managed control session. */
export class NativeExtensionHost {
  private readonly extension: Extension;
  private readonly validators = new WeakMap<Tool, ValidateFunction>();
  private readonly calls = new Map<
    string,
    Map<string, { name: string; input: string; result: Promise<Json> }>
  >();
  private readonly observer: Observer;
  private readonly fingerprint: string;
  private readonly checked = new Set<string>();
  private disposed = false;
  private readonly pending = new Map<string, number>();
  constructor(
    extension: Extension,
    observation?: Observation,
    private readonly binding?: {
      harness: string;
      store?: NativeSessionBindings;
      configuration?: Record<string, Json>;
    },
  ) {
    this.observer = new Observer(observation, { 'hh.origin': 'native-plugin' });
    this.extension = prepareExtension(
      extension,
      this.validators,
      new Set(),
      createSchemaValidator(),
    );
    this.fingerprint = createHash('sha256')
      .update(
        canonical({
          definition: this.definition(),
          hooks: Object.keys(this.extension.hooks ?? {}).sort(),
          configuration: binding?.configuration ?? {},
        }),
      )
      .digest('hex');
  }
  /** First contribution pins configuration; check-only refuses unbound historical sessions. */
  bindSession(sessionId: string, create = true): void {
    this.active();
    if (!sessionId) throw new Error('Native session identity required');
    if (this.checked.has(sessionId)) return;
    const result: unknown = this.binding?.store?.claim(
      {
        harness: this.binding.harness,
        extensionId: this.extension.id,
        sessionId,
        fingerprint: this.fingerprint,
      },
      create,
    );
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
      throw new Error('Native session bindings must be synchronous');
    }
    if (this.binding?.store) this.checked.add(sessionId);
  }
  definition(): Omit<Extension, 'hooks' | 'tools'> & { tools: Omit<Tool, 'execute'>[] } {
    this.active();
    return {
      id: this.extension.id,
      version: this.extension.version,
      ...(this.extension.systemPrompt !== undefined
        ? { systemPrompt: this.extension.systemPrompt }
        : {}),
      tools: (this.extension.tools ?? []).map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema: structuredClone(inputSchema),
      })),
    };
  }
  private active(): void {
    if (this.disposed) throw new Error('Extension disposed');
  }
  async hook(name: HookName, sessionId: string): Promise<void> {
    this.bindSession(sessionId);
    this.pending.set(sessionId, (this.pending.get(sessionId) ?? 0) + 1);
    try {
      await this.dispatch(name, sessionId);
    } finally {
      const count = (this.pending.get(sessionId) ?? 1) - 1;
      if (count) this.pending.set(sessionId, count);
      else this.pending.delete(sessionId);
    }
  }
  private async dispatch(name: HookName, sessionId: string, tool?: string): Promise<void> {
    let failed = false;
    await this.observer.async(
      'hook.' + name,
      { 'hh.native.session.id': sessionId },
      () =>
        invokeHooks(
          [this.extension],
          name,
          sessionId,
          tool,
          () => {
            failed = true;
            this.observer.emit('hook.' + name, 'failed', sessionId);
          },
          'native-plugin',
        ),
      () => (failed ? 'failed' : 'completed'),
    );
  }

  invoke(name: string, input: Json, context: ToolContext): Promise<Json> {
    this.active();
    if (!context.sessionId || !context.callId)
      return Promise.reject(new Error('Native session and tool call identity required'));
    try {
      this.bindSession(context.sessionId);
    } catch (error) {
      return Promise.reject(error);
    }
    let calls = this.calls.get(context.sessionId);
    if (!calls) {
      calls = new Map();
      this.calls.set(context.sessionId, calls);
    }
    const serialized = canonical(input),
      previous = calls.get(context.callId);
    if (previous)
      return previous.name === name && previous.input === serialized
        ? previous.result
        : Promise.reject(new Error('Tool call identity collision'));
    if (calls.size >= 10000)
      return Promise.reject(new Error('Session tool receipt capacity reached'));
    this.pending.set(context.sessionId, (this.pending.get(context.sessionId) ?? 0) + 1);
    const result = this.observer.async(
      'tool',
      {
        'hh.native.session.id': context.sessionId,
        'hh.tool.call.id': context.callId,
        'hh.tool.name': name,
      },
      () =>
        invokeTool(
          this.extension.tools?.find((t) => t.name === name),
          input,
          context,
          this.validators,
          (hook, tool) => this.dispatch(hook, context.sessionId, tool),
        ),
    );
    const settled = () => {
      const count = (this.pending.get(context.sessionId) ?? 1) - 1;
      if (count) this.pending.set(context.sessionId, count);
      else this.pending.delete(context.sessionId);
    };
    void result.then(settled, settled);
    calls.set(context.callId, { name, input: serialized, result });
    return result;
  }
  releaseSession(sessionId: string): void {
    if (this.pending.has(sessionId)) throw new Error('Native tool in use');
    this.calls.delete(sessionId);
    this.checked.delete(sessionId);
  }
  dispose(): void {
    if (this.pending.size) throw new Error('Native tool in use');
    this.disposed = true;
    this.calls.clear();
    this.checked.clear();
  }
}
