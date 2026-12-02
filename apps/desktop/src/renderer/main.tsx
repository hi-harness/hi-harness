/// <reference types="vite/client" />
import { reportRendererError } from './monitoring.js';
import { hhColors } from '@hh/design-tokens';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { DeveloperToolsWindow } from './developer-tools.js';
import { InstalledSetupView } from './installed-setup.js';
import { desktopLanguage } from './locale.js';
import { PetProvider } from './pet-avatar.js';
import './styles.css';
import './pets.css';
import './ui-refinement.css';
import './overlay-motion.css';

for (const [name, value] of Object.entries(hhColors))
  document.documentElement.style.setProperty(`--${name}`, value);

const root = document.getElementById('root');
if (!root) throw new Error('Desktop root element is missing');
desktopLanguage();
const desktopRoot = createRoot(root, { onUncaughtError: (error) => reportRendererError(error) });
if (location.hash === '#developer-tools' && window.webkit?.messageHandlers?.hh) {
  desktopRoot.render(
    <StrictMode>
      <DeveloperToolsWindow />
    </StrictMode>,
  );
} else if (import.meta.env.DEV && import.meta.env.VITE_HH_QUESTION_PREVIEW === '1') {
  void import('./user-question-preview.js').then(({ UserQuestionPreview }) => {
    desktopRoot.render(
      <StrictMode>
        <UserQuestionPreview />
      </StrictMode>,
    );
  });
} else {
  desktopRoot.render(
    <StrictMode>
      <PetProvider>
        {['#setup', '#setup-settings'].includes(location.hash) ? <InstalledSetupView /> : <App />}
      </PetProvider>
    </StrictMode>,
  );
}
