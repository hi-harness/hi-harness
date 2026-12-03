/// <reference types="vite/client" />
import './vendor/heroui-3.2.8.min.css';
import { reportRendererError } from './monitoring.js';
import { initializeDesktopColorMode, isWorkbenchPagePreview } from './desktop-color-mode.js';
import { applyWorkbenchMode, readWorkbenchMode } from '../workbench/style-workbench-mode.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { DeveloperToolsWindow } from './developer-tools.js';
import { InstalledSetupView } from './installed-setup.js';
import { desktopLanguage } from './locale.js';
import { PetProvider } from './pet-avatar.js';
import { DesktopToastLayer } from './result-toast.js';
import { UiTooltipLayer } from './ui-tooltip-layer.js';
import './styles.css';
import './pets.css';
import './ui-refinement.css';
import './native-controls.css';
import './overlay-motion.css';
import './date-controls.css';
import './field-variants.css';
import './responsive-controls.css';
import './dialog-layout.css';
import './ui-switch.css';
import './card-tabs.css';
import './ideas.css';
import './composer-refinement.css';
import './app-canvas.css';
import './assistant-presentation.css';
import './hover-states.css';
import './settings-surfaces.css';
import './selection-typography.css';
import './menu-spacing.css';
import './native-titlebar.js';
import './nonchat-layout.css';

if (import.meta.env.DEV && (location.hash === '#ui-workbench' || isWorkbenchPagePreview())) {
  applyWorkbenchMode(readWorkbenchMode());
} else {
  initializeDesktopColorMode();
}

const root = document.getElementById('root');
if (!root) throw new Error('Desktop root element is missing');
desktopLanguage();
const desktopRoot = createRoot(root, { onUncaughtError: (error) => reportRendererError(error) });
if (import.meta.env.DEV && location.hash === '#ui-workbench') {
  void import('../workbench/style-workbench.js').then(({ StyleWorkbench }) => {
    desktopRoot.render(
      <StrictMode>
        <StyleWorkbench />
        <DesktopToastLayer />
        <UiTooltipLayer />
      </StrictMode>,
    );
  });
} else if (location.hash === '#developer-tools' && window.webkit?.messageHandlers?.hh) {
  desktopRoot.render(
    <StrictMode>
      <DeveloperToolsWindow />
      <DesktopToastLayer />
      <UiTooltipLayer />
    </StrictMode>,
  );
} else if (import.meta.env.DEV && import.meta.env.VITE_HH_QUESTION_PREVIEW === '1') {
  void import('./user-question-preview.js').then(({ UserQuestionPreview }) => {
    desktopRoot.render(
      <StrictMode>
        <UserQuestionPreview />
        <DesktopToastLayer />
        <UiTooltipLayer />
      </StrictMode>,
    );
  });
} else {
  desktopRoot.render(
    <StrictMode>
      <PetProvider>
        {['#setup', '#setup-settings'].includes(location.hash) ? <InstalledSetupView /> : <App />}
      </PetProvider>
      <DesktopToastLayer />
      <UiTooltipLayer />
    </StrictMode>,
  );
}
