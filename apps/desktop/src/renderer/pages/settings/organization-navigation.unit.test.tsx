import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { act, useState } from 'react';
import { initializeLanguage, t } from '../../i18n/locale.js';

const noop = () => {};
Object.assign(globalThis, {
  window: { addEventListener: noop, removeEventListener: noop, __hhOrganizationManager: true },
  BroadcastChannel: undefined,
});
const { AccountMenu } = await import('../accounts/accounts.js');
const { SettingsDialog, isSettingsPage } = await import('./settings.js');
const { SettingsDetailContext } = await import('../../ui/components.js');
const { createRoot } = await import('react-dom/client');
const { window, document } = parseHTML('<html><body><div id="app"></div></body></html>');
Object.assign(globalThis, {
  window,
  document,
  localStorage: { getItem: () => window.__hhDesktopLanguage },
  __hhOrganizationManager: true,
  HTMLElement: window.HTMLElement,
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  IS_REACT_ACT_ENVIRONMENT: true,
  matchMedia: () => ({ matches: true }),
});
// Linkedom has no modal dialog or layout, and does not track the focused element.
Object.assign(window.HTMLElement.prototype, {
  showModal: noop,
  close: noop,
  scrollIntoView: noop,
  focus() {
    Object.assign(document, { activeElement: this });
  },
});

function SettingsFixture() {
  const [page, navigate] = useState('');
  const closeSettings = () => navigate('');
  return (
    <>
      <AccountMenu
        account={{
          tenantId: 'test',
          accountId: 'local',
          kind: 'local',
          username: 'user',
          displayName: 'User',
        }}
        onConfigure={navigate}
      />
      {isSettingsPage(page) && (
        <SettingsDetailContext.Provider value={{ host: null, closeSettings }}>
          <SettingsDialog
            page={page}
            onNavigate={navigate}
            onClose={closeSettings}
            extraPages={[]}
            detailHostRef={noop}
            runtimeCountRef={noop}
            storageSpaceAvailable={false}
          >
            {page}
          </SettingsDialog>
        </SettingsDetailContext.Provider>
      )}
    </>
  );
}

for (const language of ['zh-CN', 'en']) {
  test(
    language + ' account shortcut selects the organization category and restores focus',
    async (context) => {
      window.__hhDesktopLanguage = language;
      initializeLanguage();
      assert.equal(document.documentElement.lang, language);
      const root = createRoot(document.getElementById('app')!);
      context.after(async () => act(() => root.unmount()));
      await act(() => root.render(<SettingsFixture />));
      const trigger = document.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
      await act(() => trigger.click());
      const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      assert.deepEqual(
        items.map((item) => item.textContent),
        [t('settings.title'), t('organization.title'), t('settings.accounts.signOut')],
      );
      const [general, organization] = items;
      general!.focus();
      general!.dispatchEvent(
        Object.assign(new window.Event('keydown', { bubbles: true }), { key: 'ArrowDown' }),
      );
      assert.equal(document.activeElement, organization);
      await act(() => organization!.click());
      assert.equal(trigger.getAttribute('aria-expanded'), 'false');
      assert.equal(
        document.querySelector('dialog [aria-current="page"]')?.textContent,
        t('organization.title'),
      );
      assert.equal(document.querySelector('dialog h2')?.textContent, t('organization.title'));
      assert.equal(document.querySelector('.settings-body')?.textContent, 'organization');
      const heading = document.querySelector('dialog h1')!;
      assert.equal(document.activeElement, heading);
      await act(() => {
        heading.dispatchEvent(
          Object.assign(new window.Event('keydown', { bubbles: true }), { key: 'Escape' }),
        );
      });
      assert.equal(document.querySelector('dialog'), null);
      assert.equal(document.activeElement, trigger);
      await act(() => trigger.click());
      await act(() => document.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click());
      assert.equal(document.querySelector('.settings-body')?.textContent, 'about');
      const category = [...document.querySelectorAll<HTMLButtonElement>('dialog nav button')].find(
        (button) => button.textContent === t('organization.title'),
      );
      assert.ok(category);
      await act(() => category.click());
      assert.equal(document.querySelector('.settings-body')?.textContent, 'organization');
    },
  );
}
