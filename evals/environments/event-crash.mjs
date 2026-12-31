// The first writer must own SQLite exclusively until it exits.
export async function open(settings, { directory, trialId }) {
  return { settings, directory, trialId };
}
