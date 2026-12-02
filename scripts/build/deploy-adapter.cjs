// pnpm deploy resolves the generated SDK and its selected native dependencies.
exports.hooks = {
  readPackage(pkg) {
    if (pkg.dependencies?.['@hh/harness-adapter'] === 'workspace:*') {
      pkg.dependencies['@hh/harness-adapter'] = 'file:' + process.env.HH_DEPLOY_ADAPTER_DIRECTORY;
    }
    return pkg;
  },
};
