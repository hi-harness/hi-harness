/** Explicit declarations for synthetic execution drivers; native drivers declare their own. */
export function fixtureCapabilities(overrides = {}) {
  return {
    protocolVersion: 1,
    capabilities: {
      'workspace.manage': { status: 'unsupported' },
      'history.search': { status: 'unsupported' },
      'history.read': { status: 'unsupported' },
      'session.create': { status: 'supported' },
      'session.resume': { status: 'supported' },
      'session.fork': { status: 'unsupported' },
      'session.instructions': { status: 'supported' },
      'session.updateInstructions': { status: 'unsupported' },
      'session.updateModel': { status: 'unsupported' },
      'turn.start': { status: 'supported' },
      'turn.reconcile': { status: 'unsupported' },
      'turn.reconcilePersisted': { status: 'unsupported' },
      ...overrides,
    },
    configuration: [],
  };
}
