import type { StringListEdit } from '@hh/storage';

/** Return null for an out-of-range index. The caller handles it as a domain result. */
export function editStringList(current: readonly string[], edit: StringListEdit): string[] | null {
  const operations = Object.keys(edit);
  if (operations.length !== 1 || !['append', 'replace', 'remove'].includes(operations[0]!)) {
    throw new Error('Specify exactly one array operation');
  }
  if (edit.append) {
    if (!edit.append.length) throw new Error('Array edit must not be empty');
    return [...current, ...edit.append];
  }
  const numbers = edit.remove ?? edit.replace!.map((item) => item.number);
  if (!numbers.length || new Set(numbers).size !== numbers.length) {
    throw new Error('Array edit requires distinct item numbers');
  }
  if (numbers.some((number) => !Number.isInteger(number) || number < 1 || number > current.length))
    return null;
  if (edit.remove) {
    const removed = new Set(numbers);
    return current.filter((_, index) => !removed.has(index + 1));
  }
  const result = [...current];
  for (const item of edit.replace!) result[item.number - 1] = item.text;
  return result;
}
