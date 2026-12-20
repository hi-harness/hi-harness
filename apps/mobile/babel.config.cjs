const path = require('node:path');

module.exports = function babelConfig(api) {
  api.cache(true);
  const expoDir = path.dirname(require.resolve('expo/package.json'));
  const babelPresetExpo = require.resolve('babel-preset-expo', {
    paths: [__dirname, expoDir],
  });
  return {
    presets: [babelPresetExpo],
  };
};
