import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
} from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Full host tool results belong to the Pi session whose model reads them. */
export class PiToolOutput {
  private temporaryOutputDir?: string;

  constructor(private readonly historyFile: string | undefined) {}

  async truncate(toolName: string, text: string, isError: boolean) {
    // A host result is already JSON. Pi delivers a thrown error as plain text.
    const json = isError ? JSON.stringify(text) : text;
    const bytes = Buffer.byteLength(text);
    // Compact JSON has no literal line feeds. Add display breaks after encoded newlines;
    // consuming escape pairs keeps a literal backslash followed by 'n' intact.
    let lines = 1;
    const byLine = json.replace(/\\./gsu, (escape) => {
      if (escape !== '\\n') return escape;
      lines++;
      return escape + '\n';
    });
    if (bytes <= DEFAULT_MAX_BYTES && lines <= DEFAULT_MAX_LINES) return;

    // Native read pages by line and cannot return a single line over 50 KiB.
    const paged = byLine.replace(/[^\n]{1,1024}/gu, (chunk, start: number) => {
      const next = start + chunk.length;
      return next < byLine.length && byLine[next] !== '\n' ? chunk + '\n' : chunk;
    });
    const preview = truncateHead(paged);
    const directory = this.historyFile
      ? this.historyFile + '.outputs'
      : (this.temporaryOutputDir ??= join(
          process.env.PI_CODING_AGENT_DIR ?? tmpdir(),
          'hh-pi-output-' + randomUUID(),
        ));
    const path = join(directory, randomUUID() + '.txt');
    const header = `${toolName} ${isError ? 'failed with' : 'returned'} ${bytes} bytes. Showing lines 1–${preview.outputLines} of ${preview.totalLines}.`;
    let notice: string;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(path, paged, { flag: 'wx', mode: 0o600 });
      const next = { path, offset: preview.outputLines + 1, limit: 8 };
      notice = `Full JSON is line-wrapped; join lines to reconstruct it. Continue with read(${JSON.stringify(next)}).`;
    } catch (error) {
      // The business tool already completed. A spill error must not invite re-execution.
      const code = (error as NodeJS.ErrnoException).code ?? 'write_failed';
      notice = `Saving the full output failed (${code}). Do not repeat the operation.`;
    }
    return {
      content: [{ type: 'text' as const, text: `${header} ${notice}\n\n${preview.content}` }],
      details: { truncated: true },
    };
  }

  async close() {
    if (this.temporaryOutputDir)
      await rm(this.temporaryOutputDir, { recursive: true, force: true });
  }
}
