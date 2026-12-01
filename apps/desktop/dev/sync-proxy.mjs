import { WebSocket, WebSocketServer } from 'ws';

/** Authenticate upstream sync in the host transport. The renderer receives only events. */
export function desktopSyncProxy(connection, resolveConnection = () => connection) {
  const sockets = new Set();
  let active = true;
  return {
    attach,
    name: 'hh-desktop-sync',
    closeConnections() {
      for (const socket of sockets) socket.terminate();
    },
    closeBundle() {
      active = false;
      for (const socket of sockets) socket.terminate();
    },
    configureServer(server) {
      attach(server.httpServer, () => 'http://127.0.0.1:' + server.httpServer.address().port);
      // Vite shutdown must close upgraded sockets before waiting for the HTTP server.
      const close = server.close.bind(server);
      server.close = async () => {
        for (const socket of sockets) socket.terminate();
        return close();
      };
    },
  };
  function attach(httpServer, getOrigin, authorize) {
    const listener = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
    const upgrade = (request, socket, head) => {
      if (authorize && !authorize(request)) {
        socket.destroy();
        return;
      }
      if (new URL(request.url, 'http://localhost').pathname !== '/hh-sync') {
        if (authorize) socket.destroy();
        return;
      }
      if (!active) {
        socket.destroy();
        return;
      }
      if (request.headers.origin !== getOrigin()) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      let selected;
      try {
        selected = resolveConnection(request);
      } catch {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      listener.handleUpgrade(request, socket, head, (downstream) => {
        sockets.add(downstream);
        let upstream;
        const timeout = setTimeout(() => downstream.close(1008), 5000);
        downstream.on('error', () => downstream.close());
        downstream.on('close', () => {
          clearTimeout(timeout);
          sockets.delete(downstream);
          upstream?.close();
        });
        downstream.on('message', (bytes, binary) => {
          try {
            if (binary) throw new Error('invalid_frame');
            const frame = JSON.parse(bytes.toString());
            if (!upstream) {
              if (
                !frame ||
                frame.type !== 'auth' ||
                Object.keys(frame).some((key) => !['type', 'cursor'].includes(key)) ||
                (frame.cursor !== undefined &&
                  (typeof frame.cursor !== 'string' || frame.cursor.length > 200))
              )
                throw new Error('invalid_auth');
              clearTimeout(timeout);
              upstream = new WebSocket(
                new URL('/v1/sync', selected.url).href.replace(/^http/, 'ws'),
                { maxPayload: 16 * 1024 * 1024, followRedirects: false, handshakeTimeout: 5000 },
              );
              upstream.on('open', () => {
                if (downstream.readyState !== WebSocket.OPEN) {
                  upstream.close();
                  return;
                }
                upstream.send(
                  JSON.stringify({
                    type: 'auth',
                    token: selected.token,
                    mode: 'invalidate',
                    ...(selected.agentId ? { agentId: selected.agentId } : {}),
                    ...(frame.cursor ? { cursor: frame.cursor } : {}),
                  }),
                );
              });
              upstream.on('message', (data) => {
                if (downstream.readyState !== WebSocket.OPEN) return;
                if (downstream.bufferedAmount > 1_048_576) {
                  downstream.close(1013);
                  return;
                }
                downstream.send(data.toString());
              });
              upstream.on('error', () => downstream.close(1011));
              upstream.on('close', () => downstream.close(1012));
            } else if (frame?.type === 'ping' && upstream.readyState === WebSocket.OPEN) {
              upstream.send('{"type":"ping"}');
            } else throw new Error('invalid_frame');
          } catch {
            downstream.close(1008);
          }
        });
      });
    };
    httpServer.on('upgrade', upgrade);
    httpServer.once('close', () => {
      httpServer.off('upgrade', upgrade);
      for (const socket of sockets) socket.terminate();
      listener.close();
    });
  }
}
