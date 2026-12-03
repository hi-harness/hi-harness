import { desktopBridge } from './desktop-bridge.js';
import { OverlayPresence } from './overlay-presence.js';
import { t } from './locale.js';
import { useCallback, useState } from 'react';
import type { MessageEventReference } from '@hh/contracts';
import { client } from './chat-client.js';
import { desktopIdentity } from './account-client.js';
import { Icon } from './components.js';
import { DecisionRequestDrawer } from './decision-request.js';

export async function copyRequest(body: string) {
  const bridge = desktopBridge();
  if (bridge)
    await bridge.postMessage({ method: 'copyText', text: body, identity: desktopIdentity() });
  else await navigator.clipboard.writeText(body);
}

export function EventReference({ reference }: { reference: MessageEventReference }) {
  const [open, setOpen] = useState(false);
  const load = useCallback(
    (eventId: string) => client.eventRequest(eventId, reference.decisionBatchId),
    [reference.decisionBatchId],
  );
  return (
    <>
      <button
        type="button"
        className="event-reference"
        data-ui-tooltip={reference.title}
        aria-label={t('desktop.eventReference.viewOriginal', { name: String(reference.title) })}
        onClick={() => setOpen(true)}
      >
        <Icon name="file" />
        <span>{t('desktop.eventReference.originalTitle', { name: reference.title })}</span>
        <Icon name="chevron" />
      </button>
      <OverlayPresence>
        {open && (
          <DecisionRequestDrawer
            eventId={reference.eventId}
            load={load}
            copyOriginal={copyRequest}
            onClose={() => setOpen(false)}
          />
        )}
      </OverlayPresence>
    </>
  );
}
