// Serve the same static, network-disabled report container in development and production.
export function reportPreview(source) {
  const fileName = 'report-preview.html';
  return {
    name: 'hh-report-preview',
    configureServer(server) {
      server.middlewares.use('/' + fileName, (_request, response) => {
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(source);
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName, source });
    },
  };
}
