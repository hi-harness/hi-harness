import { Fragment } from 'react';
import { PetAvatar as Avatar } from './pet-avatar.js';
import { t } from './locale.js';

export function BrandMark() {
  return (
    <>
      <svg aria-hidden="true" width="0" height="0" style={{ position: 'absolute' }}>
        <filter id="hh-blue-wordmark" colorInterpolationFilters="sRGB">
          <feColorMatrix
            type="matrix"
            values="0 0 0 0 .16  0 0 0 0 .45  0 0 0 0 .94  -1.4 0 0 0 1.32"
          />
        </filter>
      </svg>
      <img className="setup-brand-mark" src="./hi-harness-wordmark.png" alt="hi harness" />
    </>
  );
}
export function SetupProgress({ step, back }: { step: number; back?: (step: number) => void }) {
  const labels = [
    t('settings.onboarding.01GetToKnowEach'),
    t('settings.onboarding.02ChooseARuntime'),
    '03 ' + t('setup.access'),
    '04 ' + t('setup.models'),
  ];
  return (
    <nav className="onboarding-steps setup-progress" aria-label={t('setup.progress')}>
      {labels.map((label, i) => (
        <Fragment key={i}>
          {i > 0 && <i />}
          {back && i > 0 && i + 1 < step ? (
            <button onClick={() => back(i + 1)}>{label}</button>
          ) : (
            <span
              aria-current={i + 1 === step ? 'step' : undefined}
              className={i + 1 === step ? 'current' : ''}
            >
              {label}
            </span>
          )}
        </Fragment>
      ))}
    </nav>
  );
}
export function WelcomeStory({ agentName }: { agentName: string }) {
  return (
    <aside className="welcome-story">
      <div className="welcome-wordmark">
        <BrandMark />
        <span>{t('settings.onboarding.yourPersonalAssistant')}</span>
      </div>
      <div className="welcome-companion">
        <div className="welcome-orbit">
          <Avatar />
        </div>
        <span className="welcome-name">{agentName}</span>
      </div>
      <h1>
        {t('settings.onboarding.niceToMeetYou')}
        <br />
        {t('settings.onboarding.letSGetStarted')}
      </h1>
      <p>
        {t('settings.onboarding.talkThroughWhatSHappening')}
        <br />
        {t('settings.onboarding.workWithYourAgentTo')}
      </p>
      <div className="welcome-footnote">
        <span /> hi harness
      </div>
    </aside>
  );
}
