import type { IconName, IconNode } from '../ui/icons.js';

type Definition = { source: string; viewBox: string; nodes: readonly IconNode[] };

// CommentFill 来自同版本 Gravity；其余面形沿 Bulb / SquareCheck / Timeline / SquareListUl 推导。
// 上游 MIT 许可与完整来源保留在 icons.ts；这些产品选中变体不冒充官方 Fill 图标。
export const navigationSolidIcons: Partial<Record<IconName, Definition>> = {
  'rail-chat': {
    source: 'CommentFill',
    viewBox: '0 0 16 16',
    nodes: [
      {
        tag: 'path',
        attributes: {
          fill: 'currentColor',
          d: 'M8 13c3.866 0 7-2 7-6s-3.134-6-7-6-7 2-7 6c0 2.16.914 3.737 2.364 4.73l.09 2.161a1.157 1.157 0 0 0 1.857.872l2.322-1.77Q7.816 13 8 13',
        },
      },
    ],
  },
  'rail-ideas': {
    source: 'ProductSolid(Bulb)',
    viewBox: '0 0 16 16',
    nodes: [
      {
        tag: 'path',
        attributes: {
          fill: 'currentColor',
          fillRule: 'evenodd',
          d: 'M6.26 15.109a4 4 0 0 0 3.48 0l.13-.063a2 2 0 0 0 1.13-1.8v-.468c0-1.352.776-2.557 1.54-3.673a5.5 5.5 0 1 0-9.08 0C4.224 10.221 5 11.426 5 12.779v.467a2 2 0 0 0 1.13 1.801zm2.828-1.35.13-.064a.5.5 0 0 0 .282-.45v-.467q0-.255.025-.5a5.33 5.33 0 0 1-3.05 0q.024.245.025.5v.467a.5.5 0 0 0 .282.45l.13.063a2.5 2.5 0 0 0 2.176 0M8 3.5A.75.75 0 0 0 8 5a1 1 0 0 1 1 1 .75.75 0 0 0 1.5 0A2.5 2.5 0 0 0 8 3.5',
        },
      },
    ],
  },
  goals: {
    source: 'ProductSolid(SquareCheck)',
    viewBox: '0 0 16 16',
    nodes: [
      {
        tag: 'path',
        attributes: {
          fill: 'currentColor',
          fillRule: 'evenodd',
          d: 'M4.5 1.5a3 3 0 0 0-3 3v7a3 3 0 0 0 3 3h7a3 3 0 0 0 3-3v-7a3 3 0 0 0-3-3zm7.092 4.46a.75.75 0 0 0-1.184-.92L7.43 8.869l-1.4-1.4A.75.75 0 0 0 4.97 8.53l2 2a.75.75 0 0 0 1.122-.07z',
        },
      },
    ],
  },
  'progress-feed': {
    source: 'ProductSolid(Timeline)',
    viewBox: '0 0 16 16',
    nodes: [
      {
        tag: 'path',
        attributes: {
          fill: 'currentColor',
          d: 'M7.25 1.25a.75.75 0 0 1 1.5 0v13.5a.75.75 0 0 1-1.5 0zM2.5 2H6v5.25H2.5A2.5 2.5 0 0 1 0 4.75V4.5A2.5 2.5 0 0 1 2.5 2zM6 8.75V14h-.5A2.5 2.5 0 0 1 3 11.5v-.25a2.5 2.5 0 0 1 2.5-2.5zM10 2h.5A2.5 2.5 0 0 1 13 4.5v.25a2.5 2.5 0 0 1-2.5 2.5H10zM10 8.75h3.5A2.5 2.5 0 0 1 16 11.25v.25a2.5 2.5 0 0 1-2.5 2.5H10z',
        },
      },
    ],
  },
  'rail-items': {
    source: 'ProductSolid(SquareListUl)',
    viewBox: '0 0 16 16',
    nodes: [
      {
        tag: 'path',
        attributes: {
          fill: 'currentColor',
          fillRule: 'evenodd',
          d: 'M4.5 1.5h7a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-7a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3zM6.25 5.25a1 1 0 1 0-2 0 1 1 0 0 0 2 0zM8 4.5h2.75a.75.75 0 0 1 0 1.5H8a.75.75 0 0 1 0-1.5zM6.25 8a1 1 0 1 0-2 0 1 1 0 0 0 2 0zM8 7.25h2.75a.75.75 0 0 1 0 1.5H8a.75.75 0 0 1 0-1.5zM6.25 10.75a1 1 0 1 0-2 0 1 1 0 0 0 2 0zM8 10h2.75a.75.75 0 0 1 0 1.5H8a.75.75 0 0 1 0-1.5z',
        },
      },
    ],
  },
};
