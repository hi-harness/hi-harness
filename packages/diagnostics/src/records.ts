import type { DiagnosticRow } from '@hh/storage/extension-storage';

export function createRecordWriter(
  write: (chunk: string, kind: DiagnosticRow['kind']) => Promise<void>,
) {
  const pending = { decisions: '', executions: '' };
  async function flush(kind: DiagnosticRow['kind']) {
    if (pending[kind]) {
      await write(pending[kind], kind);
      pending[kind] = '';
    }
  }

  return {
    async emit({ kind, collection, id, value }: DiagnosticRow) {
      pending[kind] += JSON.stringify({ collection, id, value }) + '\n';
      if (pending[kind].length >= 64 * 1024) await flush(kind);
    },
    async finish() {
      await flush('decisions');
      await flush('executions');
    },
  };
}
