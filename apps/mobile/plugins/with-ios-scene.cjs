const { copyFile } = require('node:fs/promises');
const path = require('node:path');
const {
  IOSConfig,
  withAppDelegate,
  withInfoPlist,
  withXcodeProject,
} = require('expo/config-plugins');

module.exports = function withIosScene(config) {
  config = withInfoPlist(config, (mod) => {
    mod.modResults.UIApplicationSceneManifest = {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: 'Default Configuration',
            UISceneDelegateClassName: '$(PRODUCT_MODULE_NAME).SceneDelegate',
          },
        ],
      },
    };
    return mod;
  });

  config = withAppDelegate(config, (mod) => {
    const delegate = mod.modResults;
    const replacement = '    self.initialLaunchOptions = launchOptions';
    if (delegate.contents.includes(replacement)) return mod;
    // Expo 54 initializes the factory here. Defer window creation until UIKit supplies a scene.
    const startup =
      /#if os\(iOS\) \|\| os\(tvOS\)\s+window = UIWindow\(frame: UIScreen\.main\.bounds\)\s+factory\.startReactNative\([^)]*\)\s+#endif/;
    const window = 'var window: UIWindow?';
    if (
      delegate.language !== 'swift' ||
      !delegate.contents.includes(window) ||
      !startup.test(delegate.contents)
    ) {
      throw new Error('Unrecognized Expo AppDelegate startup. Review the iOS scene integration.');
    }
    delegate.contents = delegate.contents
      .replace(
        window,
        window + '\n  var initialLaunchOptions: [UIApplication.LaunchOptionsKey: Any]?',
      )
      .replace(startup, replacement);
    return mod;
  });

  return withXcodeProject(config, async (mod) => {
    const { platformProjectRoot, projectName } = mod.modRequest;
    const filepath = path.join(projectName, 'SceneDelegate.swift');
    await copyFile(
      path.join(__dirname, 'SceneDelegate.swift'),
      path.join(platformProjectRoot, filepath),
    );
    IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
      filepath,
      groupName: projectName,
      project: mod.modResults,
    });
    return mod;
  });
};
