import type { JsonValue, StorageInstanceFormat, StorageInstancesCommand } from '@hh/contracts';

type JsonObject = { readonly [key: string]: JsonValue };
type StorageConfig = Extract<StorageInstancesCommand, { action: 'create' }>['config'];

function object(value: JsonValue | undefined): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

export function storageFormatId(format: StorageInstanceFormat) {
  return `${format.type}-${format.format}-${format.formatVersion}`;
}

export type StorageField = {
  key: string;
  label: string;
  type: 'text' | 'password' | 'integer' | 'number' | 'boolean' | 'json';
  required: boolean;
  choices?: readonly string[];
};

export function storageFields(value: JsonValue): readonly StorageField[] | undefined {
  const schema = object(value);
  if (schema?.type !== 'object') return undefined;
  const properties = object(schema.properties);
  if (schema.properties !== undefined && !properties) return undefined;
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(properties ?? {}).map(([key, value]) => {
    const field = object(value);
    const choices =
      field && Array.isArray(field.enum) && field.enum.every((item) => typeof item === 'string')
        ? (field.enum as string[])
        : undefined;
    const kind = field?.type;
    const type =
      field?.writeOnly === true || field?.format === 'password'
        ? 'password'
        : choices || kind === 'string'
          ? 'text'
          : kind === 'number' || kind === 'integer' || kind === 'boolean'
            ? kind
            : 'json';
    return {
      key,
      label: typeof field?.title === 'string' && field.title ? field.title : key,
      type,
      required: required.includes(key),
      ...(choices && type !== 'password' ? { choices } : {}),
    };
  });
}

export function storageConfig(fields: readonly StorageField[], form: FormData): StorageConfig {
  const values: [string, StorageConfig[string]][] = [];
  for (const field of fields) {
    const value = form.get(field.key);
    if (value === null || value === '') {
      if (field.required) throw new Error('invalid_request');
      continue;
    }
    if (typeof value !== 'string') throw new Error('invalid_request');
    if (field.choices && !field.choices.includes(value)) throw new Error('invalid_request');
    if (field.type === 'boolean') {
      if (value !== 'true' && value !== 'false') throw new Error('invalid_request');
      values.push([field.key, value === 'true']);
    } else if (field.type === 'number' || field.type === 'integer') {
      const numeric = Number(value);
      if (
        !value.trim() ||
        !Number.isFinite(numeric) ||
        (field.type === 'integer' && !Number.isInteger(numeric))
      )
        throw new Error('invalid_request');
      values.push([field.key, numeric]);
    } else if (field.type === 'json') {
      values.push([field.key, JSON.parse(value) as StorageConfig[string]]);
    } else {
      values.push([field.key, value]);
    }
  }
  return Object.fromEntries(values);
}
