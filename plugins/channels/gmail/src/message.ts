import { z } from 'zod';
import { isUtf8 } from 'node:buffer';
import { ChannelError, type Event } from '@hh/contracts';

type Part = {
  mimeType?: string | undefined;
  filename?: string | undefined;
  headers?: { name: string; value: string }[] | undefined;
  body?: { data?: string | undefined; attachmentId?: string | undefined } | undefined;
  parts?: Part[] | undefined;
};
const part: z.ZodType<Part> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
    body: z.object({ data: z.string().optional(), attachmentId: z.string().optional() }).optional(),
    parts: z.array(part).optional(),
  }),
);
const messageSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  internalDate: z.string().regex(/^\d+$/),
  labelIds: z.array(z.string()).optional(),
  snippet: z.string().optional(),
  payload: part,
});

export async function gmailMessageEvent(
  value: unknown,
  account: string,
  attachment: (id: string) => Promise<unknown>,
): Promise<Event> {
  const result = messageSchema.safeParse(value);
  if (!result.success) throw new ChannelError('unavailable');
  const message = result.data;
  const timestamp = new Date(Number(message.internalDate));
  if (!Number.isFinite(timestamp.getTime())) throw new ChannelError('unavailable');
  const plain: string[] = [],
    html: string[] = [];
  async function visit(node: Part): Promise<void> {
    if (node.filename) return;
    if (node.mimeType === 'text/plain' || node.mimeType === 'text/html') {
      let data = node.body?.data;
      if (data === undefined && node.body?.attachmentId) {
        const result = z
          .object({ data: z.string() })
          .safeParse(await attachment(node.body.attachmentId));
        if (!result.success) throw new ChannelError('unavailable');
        data = result.data.data;
      }
      if (data !== undefined) {
        if (!/^[A-Za-z0-9_-]*={0,2}$/.test(data)) throw new ChannelError('unavailable');
        const contentType = node.headers?.find(
          (header) => header.name.toLowerCase() === 'content-type',
        )?.value;
        const charset = /charset\s*=\s*"?([^;"\s]+)/i.exec(contentType ?? '')?.[1] ?? 'utf-8';
        let text: string;
        try {
          const bytes = Buffer.from(data, 'base64url');
          const declared = new TextDecoder(charset, { fatal: true });
          // Gmail's full payload can contain normalized UTF-8 while keeping the sender's GBK
          // header. Prefer valid UTF-8 bytes, but retain UTF-16 / escape-based decoding where
          // an original body can also happen to be a valid UTF-8 byte sequence.
          const encoded = ['utf-16le', 'utf-16be', 'iso-2022-jp'].includes(declared.encoding);
          text =
            isUtf8(bytes) && !encoded
              ? new TextDecoder('utf-8', { fatal: true }).decode(bytes)
              : declared.decode(bytes);
        } catch {
          throw new ChannelError('unavailable');
        }
        (node.mimeType === 'text/plain' ? plain : html).push(text);
      }
    }
    for (const child of node.parts ?? []) await visit(child);
  }
  await visit(message.payload);
  const header = (name: string) =>
    message.payload.headers?.find((header) => header.name.toLowerCase() === name)?.value ?? '';
  return {
    request_id: `mail:${account}:${message.id}`,
    timestamp: timestamp.toISOString(),
    client: {
      os: 'service',
      app: 'gmail',
      detail: {
        account,
        message_id: message.id,
        thread_id: message.threadId,
        label_ids: message.labelIds ?? [],
      },
    },
    body: {
      subject: header('subject'),
      from: header('from'),
      to: header('to'),
      text: plain.join('\n'),
      html: html.join('\n'),
      snippet: message.snippet ?? '',
    },
  };
}
