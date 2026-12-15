export function transport({ url, token, signal }) {
  return {
    async request(path, method = 'GET', body) {
      const dest = new URL(path, url);
      if (dest.origin !== new URL(url).origin) throw Error('Unexpected origin');
      const response = await fetch(dest, {
        method,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        redirect: 'error',
      });
      if (!response.ok)
        throw Object.assign(Error('Gateway HTTP ' + response.status), { status: response.status });
      return response.json();
    },
  };
}
