export function desktopReleaseForPackage(release, enableGitHubUpdates) {
  if (enableGitHubUpdates || !Object.hasOwn(release, 'githubReleaseRepository')) return release;
  const { githubReleaseRepository, ...manualRelease } = release;
  return { ...manualRelease, manualUpdates: true };
}
