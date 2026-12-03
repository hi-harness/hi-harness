import { useState, type CSSProperties } from 'react';
import { Icon, type IconName } from '../renderer/ui/components.js';
import { UiEmptyState } from '../renderer/ui/ui-empty-state.js';
import {
  sidechatEmptyCopy,
  type SidechatEmptyKind,
} from '../renderer/pages/chat/sidechat-empty-copy.js';
import { SidechatRuntimePlaceholder } from '../renderer/pages/chat/sidechats.js';
import { wbText } from './style-workbench-copy.js';
import { t } from '../renderer/i18n/locale.js';
import './style-workbench-quality.css';

export function EmptyStateSamples() {
  const samples: (
    | { kind: Exclude<SidechatEmptyKind, 'runtime'>; icon: IconName }
    | { kind: 'runtime' }
  )[] = [
    { kind: 'chats', icon: 'list' },
    { kind: 'search', icon: 'search' },
    { kind: 'runtime' },
    { kind: 'archived', icon: 'folder' },
  ];
  return (
    <div className="wb-empty-state-grid">
      {samples.map((sample) => (
        <div className="wb-empty-state-sample" key={sample.kind}>
          {sample.kind === 'runtime' ? (
            <SidechatRuntimePlaceholder />
          ) : (
            <UiEmptyState
              size="sm"
              {...sidechatEmptyCopy(sample.kind)}
              media={<Icon name={sample.icon} />}
            />
          )}
        </div>
      ))}
    </div>
  );
}

export function ResponsiveControlSamples() {
  const [width, setWidth] = useState(320);
  const [active, setActive] = useState(0);
  const tabs = [
    t('desktop.chat.runHistory'),
    t('desktop.chat.scheduledTasks'),
    t('desktop.chat.partnerArchive'),
  ];
  return (
    <div className="wb-responsive-samples">
      <div className="wb-inline" aria-label={wbText('sampleWidth')}>
        {[220, 320, 480].map((value) => (
          <button
            type="button"
            className="pill"
            key={value}
            aria-pressed={value === width}
            onClick={() => setWidth(value)}
          >
            {value}px
          </button>
        ))}
      </div>
      <div className="wb-responsive-frame" style={{ width }}>
        <div
          className="runs-tabs"
          role="group"
          aria-label={wbText('responsiveControls')}
          style={{ '--tab-count': tabs.length, '--tab-index': active } as CSSProperties}
        >
          {tabs.map((label, index) => (
            <button
              key={label}
              type="button"
              data-ui-tooltip={label}
              aria-label={label}
              aria-pressed={index === active}
              className={index === active ? 'active' : ''}
              onClick={() => setActive(index)}
            >
              <span className="runs-tab-label">{label}</span>
            </button>
          ))}
        </div>
      </div>
      <p className="wb-quality-note">{wbText('responsiveHint')}</p>
    </div>
  );
}

export function DividerSamples() {
  return (
    <div className="wb-divider-samples">
      <div>
        <span>{wbText('horizontalDivider')}</span>
        <hr />
      </div>
      <div className="wb-divider-columns">
        <span>{wbText('navigationSurface')}</span>
        <span>{wbText('contentSurface')}</span>
      </div>
      <code>var(--hh-divider-width)</code>
    </div>
  );
}
