import { t } from '../../i18n/locale.js';

export function modelDiscoveryError(error: unknown) {
  return t(
    error instanceof Error && ['forbidden', 'invalid_request', 'not_found'].includes(error.message)
      ? 'settings.modelSettings.gptKeyRejected'
      : 'settings.modelSettings.gptDiscoveryFailed',
  );
}
