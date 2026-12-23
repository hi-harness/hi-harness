import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import type { DesktopPresentation } from '../../setup-api.js';

declare global {
  interface Window {
    __hhOrganizationManager?: boolean;
    __hhOrganization?: {
      id: string;
      version: string;
      providerId: string;
      messages?: Record<string, Record<string, string>>;
    };
    __hhOrganizationPresentation?: (
      react: typeof React,
      jsx: typeof jsxRuntime,
    ) => DesktopPresentation;
  }
}

// The installed host verifies the signed module before injecting it into its main document.
export const presentation: DesktopPresentation | undefined =
  typeof window === 'undefined'
    ? undefined
    : window.__hhOrganizationPresentation?.(React, jsxRuntime);
if (
  typeof window !== 'undefined' &&
  window.__hhOrganization &&
  presentation?.providerId !== window.__hhOrganization.providerId
)
  throw new Error('organization_presentation_mismatch');
