import { View } from '../rn.js';
import { useTheme } from '../theme/index.js';

// Connected strokes on a 24-unit grid. A three-number segment is a circle (x,y,r).
const shapes = {
  menu: [
    [4, 6, 20, 6],
    [4, 12, 20, 12],
    [4, 18, 20, 18],
  ],
  plus: [
    [4, 12, 20, 12],
    [12, 4, 12, 20],
  ],
  send: [
    [5, 11, 12, 4, 19, 11],
    [12, 4, 12, 20],
  ],
  stop: [[6, 6, 18, 6, 18, 18, 6, 18, 6, 6]],
  check: [[4, 12, 9, 17, 20, 6]],
  close: [
    [5, 5, 19, 19],
    [5, 19, 19, 5],
  ],
  'chevron-right': [[9, 5, 16, 12, 9, 19]],
  'chevron-down': [[5, 9, 12, 16, 19, 9]],
  shield: [[12, 2, 20, 6, 20, 13, 18, 17, 12, 22, 6, 17, 4, 13, 4, 6, 12, 2]],
  terminal: [
    [4, 6, 10, 12, 4, 18],
    [12, 18, 21, 18],
  ],
  file: [
    [5, 2, 14, 2, 19, 7, 19, 22, 5, 22, 5, 2],
    [14, 2, 14, 7, 19, 7],
    [9, 13, 15, 13],
    [9, 17, 13, 17],
  ],
  folder: [[2, 5, 9, 5, 12, 8, 22, 8, 22, 20, 2, 20, 2, 5]],
  bell: [
    [10, 20, 12, 22, 14, 20],
    [3, 17, 5, 13, 6, 7, 8, 4, 12, 3, 16, 4, 18, 7, 19, 13, 21, 17, 3, 17],
  ],
  calendar: [
    [3, 5, 21, 5, 21, 21, 3, 21, 3, 5],
    [3, 10, 21, 10],
    [8, 2, 8, 7],
    [16, 2, 16, 7],
  ],
  settings: [
    [2, 7, 5, 7],
    [8, 7, 3],
    [11, 7, 22, 7],
    [2, 17, 13, 17],
    [16, 17, 3],
    [19, 17, 22, 17],
  ],
  spark: [
    [11, 3, 13, 10, 20, 12, 13, 14, 11, 21, 9, 14, 2, 12, 9, 10, 11, 3],
    [19, 2, 19, 7],
    [16.5, 4.5, 21.5, 4.5],
  ],
  link: [
    [10, 7, 14, 3, 18, 3, 21, 6, 21, 10, 17, 14],
    [14, 17, 10, 21, 6, 21, 3, 18, 3, 14, 7, 10],
    [8, 16, 16, 8],
  ],
  qr: [
    [3, 3, 9, 3, 9, 9, 3, 9, 3, 3],
    [15, 3, 21, 3, 21, 9, 15, 9, 15, 3],
    [3, 15, 9, 15, 9, 21, 3, 21, 3, 15],
    [15, 21, 15, 15, 18, 15, 18, 18, 21, 18, 21, 21],
  ],
  copy: [
    [9, 9, 21, 9, 21, 21, 9, 21, 9, 9],
    [5, 15, 3, 15, 3, 3, 15, 3, 15, 5],
  ],
  quote: [
    [4, 18, 9, 13, 9, 6, 3, 6, 3, 12, 9, 12],
    [16, 18, 21, 13, 21, 6, 15, 6, 15, 12, 21, 12],
  ],
  paperclip: [
    [7, 12, 15, 4, 18, 3, 21, 6, 20, 9, 9, 20, 5, 20, 2, 17, 2, 13, 12, 3],
    [16, 8, 8, 16, 6, 16, 6, 14, 9, 11],
  ],
  moon: [[11, 3, 6, 5, 3, 10, 4, 16, 8, 20, 14, 21, 19, 18, 21, 14, 16, 15, 12, 13, 10, 9, 11, 3]],
  sun: [
    [12, 12, 5],
    ...Array.from({ length: 8 }, (_, i) =>
      [8, 11].flatMap((r) => [
        12 + r * Math.cos((i * Math.PI) / 4),
        12 + r * Math.sin((i * Math.PI) / 4),
      ]),
    ),
  ],
  alert: [
    [12, 12, 10],
    [12, 7, 12, 13],
    [12, 17, 12, 17.2],
  ],
  lock: [
    [5, 10, 19, 10, 19, 21, 5, 21, 5, 10],
    [8, 10, 8, 6, 9, 4, 12, 3, 15, 4, 16, 6, 16, 10],
    [12, 14, 12, 17],
  ],
  refresh: [
    [21, 10, 19, 6, 15, 3, 9, 3, 5, 6, 3, 11],
    [16, 10, 21, 10, 21, 4],
    [3, 14, 5, 18, 9, 21, 15, 21, 19, 18, 21, 14],
    [8, 14, 3, 14, 3, 20],
  ],
  search: [
    [10, 10, 7],
    [15, 15, 21, 21],
  ],
  chat: [[3, 20, 4, 15, 3, 10, 5, 6, 9, 3, 15, 3, 20, 7, 21, 13, 18, 18, 13, 20, 8, 19, 3, 20]],
};
export type IconName = keyof typeof shapes;
export interface IconProps {
  name: IconName;
  size?: number;
  color?: string | undefined;
}
export function Icon({ name, size = 20, color }: IconProps) {
  const theme = useTheme(),
    ink = color ?? theme.colors.ink,
    k = size / 24,
    w = theme.metrics.iconStroke * k;
  return (
    <View accessible={false} style={{ width: size, height: size }}>
      {shapes[name].map((path, i) => {
        const [x = 0, y = 0, r = 0] = path;
        if (path.length === 3)
          return (
            <View
              key={i}
              style={{
                position: 'absolute',
                left: (x - r) * k,
                top: (y - r) * k,
                width: 2 * r * k,
                height: 2 * r * k,
                borderWidth: w,
                borderColor: ink,
                borderRadius: r * k,
              }}
            />
          );
        return path.map((a, j) => {
          if (j % 2 || j + 3 >= path.length) return null;
          const b = path[j + 1]!,
            dx = path[j + 2]! - a,
            dy = path[j + 3]! - b,
            length = Math.hypot(dx, dy) * k + w;
          return (
            <View
              key={j}
              style={{
                position: 'absolute',
                left: (a + dx / 2) * k - length / 2,
                top: (b + dy / 2) * k - w / 2,
                width: length,
                height: w,
                borderRadius: w,
                backgroundColor: ink,
                transform: [{ rotate: Math.atan2(dy, dx) + 'rad' }],
              }}
            />
          );
        });
      })}
    </View>
  );
}
