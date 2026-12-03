import { desktopLanguage } from '../../../i18n/locale.js';

export function messageTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const locale = desktopLanguage();
  const time = date.toLocaleTimeString(locale, {
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  });
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (date >= today) return time;
  const week = new Date(today);
  week.setDate(week.getDate() - ((week.getDay() + 6) % 7));
  if (date >= week) return `${date.toLocaleDateString(locale, { weekday: 'short' })} ${time}`;
  const day = date.toLocaleDateString(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return `${day} ${time}`;
}
