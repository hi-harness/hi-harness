import assert from 'node:assert/strict';
export const manifest = {
  id: 'unlisted-apps',
  kind: 'channel',
  version: '1',
  contractVersion: 1,
  implementation: 'implemented',
};
export const apps = new Set(['calendar']);
export const channelPlugin = {
  id: manifest.id,
  configurationOptional: true,
  async configure() {
    return {
      manifest,
      async applications(_context, { search = '', applicationId }) {
        const applications = [...apps]
          .filter((id) => (applicationId ? id === applicationId : id.includes(search)))
          .map((id) => ({
            pluginId: manifest.id,
            applicationId: id,
            presentation: {
              name: 'Test ' + id,
              description: id + ' account',
              logo: '',
              summary: '',
              sources: [],
              abilities: [],
              permissions: [],
            },
          }));
        return { applications, categories: [] };
      },
      bind(_context, app, connectionId) {
        assert.ok(apps.has(app));
        return {
          connectionId,
          plugin: {
            manifest,
            presentation: { name: app, sources: [] },
            async create(host) {
              const schema = { type: 'object', properties: { folder: { type: 'string' } } };
              let subscriptions = [];
              return {
                account: () => app + ' account',
                async start() {},
                async stop() {},
                async discover({ kind, id, query = '' }) {
                  const items = (
                    kind === 'tools' ? [app + '_read'] : app === 'calendar' ? ['changed'] : []
                  ).filter((name) => (id ? name === id : name.includes(query)));
                  return items.map((name) => ({
                    id: name,
                    name,
                    description: name,
                    ...(id ? { parameters: schema } : {}),
                  }));
                },
                async settings() {
                  return { subscriptions, listener: subscriptions.length ? 'waiting' : 'idle' };
                },
                async configure(change) {
                  if (change.action === 'unsubscribe')
                    subscriptions = subscriptions.filter((s) => s.id !== change.id);
                  if (change.action === 'subscribe') {
                    subscriptions.push({
                      id: 'one',
                      label: 'Calendar changed',
                      scope: change.config.folder,
                    });
                    await host.publish({
                      request_id: 'one',
                      timestamp: new Date().toISOString(),
                      client: { os: 'cloud', app, detail: {} },
                      body: 'changed',
                    });
                  }
                },
                async invokeTool() {
                  return connectionId;
                },
              };
            },
          },
        };
      },
      async close() {},
    };
  },
};
