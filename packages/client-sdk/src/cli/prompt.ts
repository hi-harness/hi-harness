import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';

export function interactive() {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

// Keep stdout machine-readable. A muted readline output still lets the terminal
// handle editing in raw mode without echoing the secret.
async function question(message: string, hidden: boolean) {
  if (!interactive()) throw new Error('An interactive terminal is required');
  const output = hidden
    ? new Writable({
        write(_data, _encoding, done) {
          done();
        },
      })
    : process.stderr;
  const prompt = stripVTControlCharacters(message) + ' ';
  const input = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  input.once('SIGINT', () => cancel.abort());
  input.once('close', () => cancel.abort());
  try {
    if (hidden) process.stderr.write(prompt);
    return await input.question(hidden ? '' : prompt, { signal: cancel.signal });
  } catch (error) {
    if (cancel.signal.aborted) throw new Error('Input cancelled');
    throw error;
  } finally {
    input.close();
    if (hidden) process.stderr.write('\n');
  }
}

export async function ask(message: string) {
  return (await question(message, false)).trim();
}

export function secret(message: string) {
  return question(message, true);
}

export async function readSecret(name: string) {
  let value = '';
  if (process.stdin.isTTY) value = await secret(name + ':');
  else {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      value += chunk;
      if (value.length > 16_386) throw new Error(name + ' is too long');
    }
    value = value.replace(/\r?\n$/, '');
  }
  if (!value.trim() || /[\r\n]/.test(value))
    throw new Error('Expected one non-empty line for ' + name);
  return value;
}

export async function confirm(message: string) {
  return /^(y|yes)$/i.test(await ask(message + ' [y/N]'));
}

export async function select<T>(
  label: string,
  items: readonly T[],
  display: (item: T) => string,
): Promise<T> {
  if (!items.length) throw new Error('No options available for ' + label);
  const lines = items.map((item, i) => '  ' + (i + 1) + '. ' + display(item));
  const choice = await ask([label, ...lines, 'Choose a number:'].join('\n'));
  const index = Number(choice) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= items.length)
    throw new Error('Invalid selection');
  return items[index]!;
}
