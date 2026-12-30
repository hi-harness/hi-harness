import { sources, probe, searchProbe } from './cases.mjs';

export const messageText = ({ content } = {}) =>
  Array.isArray(content) ? content.map((part) => part.text ?? '').join('\n') : (content ?? '');

export function organizerInput({ messages, stream }) {
  if (stream) return;
  const payload = /<input>\n(.*)\n<\/input>/u.exec(messageText(messages.at(-1)))?.[1];
  return payload ? JSON.parse(payload) : undefined;
}

function organize({ environment, sessions, existing_memories: existing, global_memories: global }) {
  if (global) return { memory_paths: global.map(({ memory_path }) => memory_path) };
  const update_time = new Intl.DateTimeFormat('sv-SE', {
    timeZone: environment.timezone,
    dateStyle: 'short',
    timeStyle: 'medium',
  }).format(new Date(environment.now));
  const old = existing.find(({ title }) => title === 'Digest format');
  const target = old
    ? [{ memory_path: old.memory_path, global: old.global, type: 'conflict' }]
    : [];
  return sessions.flatMap(({ sourceId, text, role }) => {
    if (role !== 'user') return [];
    const save = (title, content, memory_type, targets = [], edit = null) => [
      {
        type: edit ? 'edit' : 'add',
        memory_type,
        title,
        description: content,
        content,
        confidence: 0.9,
        global: memory_type === 'user',
        target: targets,
        update_time,
        occur_date: null,
        valid_to: null,
        check_scope: null,
        edit_target: edit,
        evidence: [{ sourceId, quote: text }],
      },
    ];
    switch (text) {
      case sources.preference:
        return save('Digest format', 'The default digest format is MATRIX.', 'user');
      case sources.responsibility:
        return save(
          'Field Support',
          'Ongoing Field Support responsibility is IRRIGATION.',
          'observation',
        );
      case sources.confirmation:
        return old
          ? save(
              'Digest format',
              old.content,
              'user',
              [{ memory_path: old.memory_path, global: old.global, type: 'merge' }],
              old.memory_path,
            )
          : [];
      case sources.correction:
        return save('Digest format', 'The default digest format is PARAGRAPH.', 'user', target);
      case sources.withdrawal:
        return old
          ? [
              {
                type: 'delete',
                content: text,
                confidence: 0.95,
                global: old.global,
                target,
                update_time,
              },
            ]
          : [];
      default:
        return [];
    }
  });
}

export function scriptedCompletion(body, response) {
  const { messages, stream } = body;
  const last = messages.at(-1);
  const text = messageText(last);
  if (!stream) {
    const payload = organizerInput(body);
    const content = payload ? JSON.stringify(organize(payload)) : 'Garden digest';
    response.setHeader('content-type', 'application/json');
    return response.end(
      JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }),
    );
  }

  let reply = 'Acknowledged.';
  let tool;
  const offers = (name) => body.tools?.some(({ function: fn }) => fn.name === name);
  if (last?.role === 'user') {
    if (text.includes(probe) && offers('memory_search_local')) {
      const profile =
        /<current_user_profile>([\s\S]*?)<\/current_user_profile>/u.exec(text)?.[1] ?? '';
      const recall = /<memory source="recall">([\s\S]*?)<\/memory>/u.exec(text)?.[1] ?? '';
      const format =
        (profile + '\n' + recall).match(/default digest format is (MATRIX|PARAGRAPH)/u)?.[1] ??
        'UNSPECIFIED';
      const owner = /responsibility is IRRIGATION/u.test(recall) ? 'IRRIGATION' : 'UNSPECIFIED';
      reply = `FORMAT=${format} OWNER=${owner}`;
    } else if (text.includes(searchProbe) && offers('memory_search_local')) {
      tool = ['digest-search', 'memory_search_local', { query: 'digest' }];
    } else {
      const path = /Read (local\/generated:[\w:-]+) using memory_get/u.exec(text)?.[1];
      if (path && offers('memory_get')) tool = ['digest-read', 'memory_get', { path }];
    }
  }
  return streamReply(body, response, reply, tool);
}

export function streamReply(body, response, reply, tool) {
  const { model, messages } = body;
  const last = messages.at(-1);
  const offers = (name) => body.tools?.some(({ function: fn }) => fn.name === name);
  if (!tool && last?.role === 'user' && offers('request_output')) {
    tool = [
      'reply',
      'request_output',
      { reason: 'direct_reply', content: { type: 'text', text: reply } },
    ];
  }

  const delta = tool
    ? {
        tool_calls: [
          {
            index: 0,
            id: tool[0],
            type: 'function',
            function: { name: tool[1], arguments: JSON.stringify(tool[2]) },
          },
        ],
      }
    : { content: reply };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [chunk, finish_reason] of [
    [{ role: 'assistant' }, null],
    [delta, null],
    [{}, tool ? 'tool_calls' : 'stop'],
  ]) {
    response.write(
      `data: ${JSON.stringify({
        id: 'personalization-fixture',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [{ index: 0, delta: chunk, finish_reason }],
      })}\n\n`,
    );
  }
  response.end('data: [DONE]\n\n');
}
