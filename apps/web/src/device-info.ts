import { cleanLabel } from '@hi-harness/secure-transport/client';
import { createDeviceClient } from '@hi-harness/client-sdk';
import type { Connection } from './browser.js';

type Agent = {
  userAgent?: string;
  maxTouchPoints?: number;
  userAgentData?: { platform?: string; model?: string; brands?: readonly { brand: string }[] };
};
export function detectDeviceInfo(source: Agent = globalThis.navigator ?? {}) {
  const { userAgent: ua = '', userAgentData: data } = source;
  const brands = data?.brands?.map((b) => b.brand).join(' ') ?? '';
  const platform = ua + ' ' + (data?.platform ?? '');
  const browser = /MicroMessenger/i.test(ua)
    ? 'WeChat'
    : /DingTalk/i.test(ua)
      ? 'DingTalk'
      : /Edg(?:A|iOS)?\/|Microsoft Edge/i.test(ua + ' ' + brands)
        ? 'Edge'
        : /FxiOS|Firefox/i.test(ua)
          ? 'Firefox'
          : /OPR\//i.test(ua)
            ? 'Opera'
            : /Chrome|CriOS|Chromium/i.test(ua + ' ' + brands)
              ? 'Chrome'
              : /Safari/i.test(ua)
                ? 'Safari'
                : '';
  let device = '',
    os = '';
  if (
    /iPhone|iPad|iPod|\biOS\b/i.test(platform) ||
    (/Macintosh/.test(ua) && (source.maxTouchPoints ?? 0) > 1)
  ) {
    device = /iPad|Macintosh/.test(ua) ? 'iPad' : 'iPhone';
    const version = /OS (\d+)/.exec(ua)?.[1];
    os = version ? 'iOS ' + version : 'iOS';
  } else if (/Android/i.test(platform)) {
    device =
      data?.model ||
      /;\s*((?:Pixel|SM-|Xiaomi|Redmi|HUAWEI|HONOR|OPPO|vivo|OnePlus)[^;)]+)/i
        .exec(ua)?.[1]
        ?.split(/ Build\//i)[0]
        ?.trim() ||
      'Android';
    const version = /Android (\d+)/i.exec(ua)?.[1];
    os = version ? 'Android ' + version : 'Android';
  } else if (/Macintosh|Mac OS|macOS/i.test(platform)) {
    device = 'Mac';
    os = 'macOS';
  } else if (/Windows/i.test(platform)) device = 'Windows';
  else if (/Linux/i.test(platform)) device = 'Linux';
  const defaultName = cleanLabel([device, browser].filter(Boolean).join(' · ')) || 'Unknown Device';
  const details = [os, browser].filter(Boolean).join(' · ');
  return {
    defaultName,
    deviceModel: cleanLabel(os && device !== os ? device + ' (' + details + ')' : defaultName),
  };
}
const key = 'hh_web_device_name';
export function deviceProfile(name?: string) {
  const { defaultName, deviceModel } = detectDeviceInfo();
  if (name === undefined) {
    try {
      name = globalThis.localStorage?.getItem(key) ?? '';
    } catch {
      /* Storage disabled. */
    }
  }
  return { deviceName: cleanLabel(name) || defaultName, deviceModel };
}
export function rememberName(name: string) {
  try {
    globalThis.localStorage?.setItem(key, name);
  } catch {
    /* Pairing also works without storage. */
  }
}
export async function syncProfile(connection: Connection, name: string) {
  const profile = deviceProfile(name);
  await createDeviceClient(connection).updateProfile(profile);
  rememberName(profile.deviceName);
  return profile.deviceName;
}
