import { LanguageSettings } from '../settings/language-settings.js';
import { Fragment, createContext, useContext, type ReactNode } from 'react';
import { PetAvatar as Avatar } from '../pets/pet-avatar.js';
import { t } from '../../i18n/locale.js';

const SetupShellContext = createContext(false);
export function SetupPage({
  children,
  agentName,
  className = 'onboarding',
}: {
  children: ReactNode;
  agentName: string;
  className?: string;
}) {
  const nested = useContext(SetupShellContext);
  if (nested) return <>{children}</>;
  return (
    <SetupShellContext value={true}>
      <main className={`${className} setup-fixed-shell`}>
        <WelcomeStory agentName={agentName} />
        <LanguageSettings login />
        {children}
      </main>
    </SetupShellContext>
  );
}

export function BrandMark() {
  return (
    <svg className="setup-brand-mark" role="img" aria-label="hi harness" viewBox="88 58 924 163">
      <defs>
        <filter
          id="hh-blue-wordmark"
          x="0"
          y="0"
          width="100%"
          height="100%"
          colorInterpolationFilters="sRGB"
        >
          <feColorMatrix
            type="matrix"
            values="0 0 0 0 .16  0 0 0 0 .45  0 0 0 0 .94  -1.4 0 0 0 1.32"
          />
        </filter>
      </defs>
      <image
        href="./hi-harness-wordmark.png"
        width="1100"
        height="280"
        filter="url(#hh-blue-wordmark)"
      />
    </svg>
  );
}
export function SetupProgress({
  step,
  back,
  languageInShell = false,
}: {
  step: number;
  back?: (step: number) => void;
  languageInShell?: boolean;
}) {
  const fixedShell = useContext(SetupShellContext);
  const labels = [
    t('settings.onboarding.01GetToKnowEach'),
    t('settings.onboarding.02ChooseARuntime'),
    t('setup.accessStep'),
    t('setup.modelsStep'),
  ];
  return (
    <>
      {!fixedShell && !languageInShell && <LanguageSettings login />}
      <nav className="onboarding-steps setup-progress" aria-label={t('setup.progress')}>
        {labels.map((label, i) => (
          <Fragment key={i}>
            {i > 0 && <i />}
            {back && i + 1 < step ? (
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
    </>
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
          <Avatar continuityKey="hh-onboarding-pet-playback" />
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
