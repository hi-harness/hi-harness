// Classify public endpoints without retaining path parameters or queries.
function endpoint(path) {
  if (path.startsWith('/v1/chat/conversations/')) {
    if (path.includes('/runs/')) return 'chat.run';
    if (path.endsWith('/messages')) return 'chat.send';
    return path.endsWith('/main') ? 'chat.main' : 'chat.get';
  }
  if (path.startsWith('/v1/model-usage/')) return 'model-usage';
  if (path.startsWith('/v1/goals')) return 'goals';
  if (path.startsWith('/v1/memories')) return 'memories';
  return 'other';
}
export function transport({ url, token, signal, engineering }) {
  return {
    async request(path, method = 'GET', body) {
      const dest = new URL(path, url);
      if (dest.origin !== new URL(url).origin) throw Error('Unexpected origin');
      const start = performance.now();
      let response;
      try {
        response = await fetch(dest, {
          method,
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
          redirect: 'error',
        });
        if (!response.ok)
          throw Object.assign(Error('Gateway HTTP ' + response.status), {
            status: response.status,
          });
        return await response.json();
      } finally {
        engineering?.('gateway.request', {
          endpoint: endpoint(dest.pathname),
          method,
          httpStatus: response?.status,
          durationMs: performance.now() - start,
        });
      }
    },
  };
}
