import type { CSSProperties } from 'react';
import { Icon, type IconName } from './components.js';
import './topic-icon.css';

type TopicIconPalette = {
  icon: IconName;
  light: readonly [start: string, end: string];
  dark: readonly [start: string, end: string];
};

const palettes = {
  meetings: {
    icon: 'calendar',
    light: ['#eff6ff', '#deecff'],
    dark: ['#2b4058', '#223247'],
  },
  messages: {
    icon: 'chat',
    light: ['#ebfcf5', '#d8faeb'],
    dark: ['#234638', '#1a352d'],
  },
  documents: {
    icon: 'file',
    light: ['#f7edff', '#efdefb'],
    dark: ['#453154', '#362741'],
  },
  todos: {
    icon: 'checklist',
    light: ['#fff0f4', '#ffdeeb'],
    dark: ['#513347', '#42283a'],
  },
  inspection: {
    icon: 'binoculars',
    light: ['#fff4e7', '#ffead7'],
    dark: ['#523b2b', '#412e21'],
  },
  discover: {
    icon: 'ideas',
    light: ['#fff9df', '#fff0bd'],
    dark: ['#4d4427', '#3d351f'],
  },
  progress: {
    icon: 'globe',
    light: ['#fff4f3', '#ffe2e3'],
    dark: ['#53363a', '#422a30'],
  },
  goal: {
    icon: 'goals',
    light: ['#f0f2ff', '#e4e9ff'],
    dark: ['#343b59', '#2a304a'],
  },
} as const satisfies Record<string, TopicIconPalette>;

export type TopicIconKind = keyof typeof palettes;
export const topicIconPalettes: Readonly<Record<TopicIconKind, TopicIconPalette>> = palettes;

export function isTopicIconKind(id: string): id is TopicIconKind {
  return Object.hasOwn(topicIconPalettes, id);
}

export function TopicIcon({
  kind,
  size = 'card',
  mode,
}: {
  kind: TopicIconKind;
  size?: 'card' | 'compact' | 'menu';
  mode?: 'light' | 'dark';
}) {
  const { icon, light, dark } = topicIconPalettes[kind];
  const style = {
    '--topic-icon-light-start': light[0],
    '--topic-icon-light-end': light[1],
    '--topic-icon-dark-start': dark[0],
    '--topic-icon-dark-end': dark[1],
  } as CSSProperties;

  return (
    <span className="topic-icon" data-size={size} data-mode={mode} aria-hidden="true" style={style}>
      <span className="topic-icon-visual">
        <Icon name={icon} />
      </span>
    </span>
  );
}
