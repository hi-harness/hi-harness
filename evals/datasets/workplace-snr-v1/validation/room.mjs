// Match the original V1 session adapter, including the metadata line.
export function roomDocument(turns) {
  return turns
    .map((m) => {
      const meta = JSON.stringify({
        message_id: m.turn_id,
        author_actor_id: 'User',
        author_kind: 'human',
        channel: m.channel,
        group: null,
      });
      return (
        '## ' +
        m.timestamp +
        ' · User\n\nMessage metadata: ' +
        meta +
        '\n\n' +
        m.text.replace(/^## /gmu, '\\## ') +
        '\n'
      );
    })
    .join('\n');
}
