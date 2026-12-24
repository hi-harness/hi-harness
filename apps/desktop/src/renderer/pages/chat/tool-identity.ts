/** Tool ownership is decided once here and shared by classification, labels, and previews. */
export type ToolOwner = 'direct' | 'hh' | 'browser' | 'unknown';

export type ToolIdentity = {
  owner: ToolOwner;
  /** Lowercase final name segment, preserving underscores for exact label aliases. */
  raw: string;
  /** Separator-free final segment, used for alias tables and summary categories. */
  key: string;
};

const unknown: ToolIdentity = { owner: 'unknown', raw: '', key: '' };
const browserServers = new Set([
  'browser',
  'chrome',
  'chromium',
  'edge',
  'playwright',
  'puppeteer',
]);
const directName = /^[a-z0-9_-]+$/;

export const browserNavigations = new Set([
  'open',
  'navigate',
  'goto',
  'visit',
  'openpage',
  'openurl',
]);
export const browserSearches = new Set([
  'websearch',
  'webfetch',
  'searchweb',
  'fetchurl',
  'websearchpreview',
  'websearchrequest',
  'fetchwebpage',
]);

export function toolIdentity(name: string): ToolIdentity {
  const value = name.trim().toLowerCase();
  if (!value) return unknown;
  const parts = value.split('__');
  let owner: ToolOwner;
  let raw: string;
  if (parts.length === 1) {
    // Dotted, colon-separated, or slash-separated names belong to unknown providers.
    if (!directName.test(value)) return unknown;
    owner = 'direct';
    raw = value;
  } else if (parts.length === 3 && parts[0] === 'mcp' && parts[1] && parts[2]) {
    raw = parts[2];
    if (parts[1] === 'hh') owner = 'hh';
    else if (browserServers.has(parts[1])) owner = 'browser';
    else return unknown;
  } else return unknown;
  const key = raw.replace(/[_-]/g, '');
  return key ? { owner, raw, key } : unknown;
}

export function ownedTool(identity: ToolIdentity) {
  return identity.owner === 'direct' || identity.owner === 'hh';
}
