import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const route = '/__ui-workbench/tokens';
const sourceName = 'packages/design-tokens/src/theme.ts';
const objectPrefix = 'export const hhTheme = ';
const objectSuffix = ' as const;';
const maxBodyBytes = 64 * 1024;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) =>
  object(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

function parseSource(text) {
  const start = text.indexOf(objectPrefix);
  const from = start + objectPrefix.length;
  const to = text.indexOf(objectSuffix, from);
  if (start < 0 || to < from) throw error('样式源码格式已变化，请检查主题文件。', 409);
  let theme;
  try {
    theme = JSON.parse(text.slice(from, to));
  } catch {
    throw error('样式源码需要使用标准 JSON 对象。', 409);
  }
  if (!exactKeys(theme, ['colors', 'metrics']) || !object(theme.colors) || !object(theme.metrics))
    throw error('样式源码结构已变化，请检查主题文件。', 409);
  return { theme, from, to };
}

function validColorLiteral(value) {
  if (/^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return true;
  const match = value.match(/^(rgb|rgba|hsl|hsla|oklch)\(([^()]*)\)$/i);
  if (!match) return false;
  const kind = match[1].toLowerCase();
  const commaSeparated = match[2].includes(',');
  let parts;
  if (commaSeparated) {
    if (kind === 'oklch' || match[2].includes('/')) return false;
    parts = match[2].split(',').map((part) => part.trim());
    if (parts.length < 3 || parts.length > 4) return false;
  } else {
    const split = match[2].split('/');
    if (split.length > 2) return false;
    parts = split[0].trim().split(/\s+/);
    if (parts.length !== 3) return false;
    if (split[1] !== undefined) parts.push(split[1].trim());
  }
  if (!parts.every((part) => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%?$/.test(part))) return false;
  const values = parts.map((part) => Number.parseFloat(part));
  if (!values.every(Number.isFinite)) return false;
  if (parts[3] && (values[3] < 0 || values[3] > (parts[3].endsWith('%') ? 100 : 1))) return false;
  if (kind === 'rgb' || kind === 'rgba') {
    if (
      commaSeparated &&
      parts.slice(0, 3).some((part) => part.endsWith('%') !== parts[0].endsWith('%'))
    )
      return false;
    return parts
      .slice(0, 3)
      .every(
        (part, index) => values[index] >= 0 && values[index] <= (part.endsWith('%') ? 100 : 255),
      );
  }
  if (kind === 'hsl' || kind === 'hsla')
    return (
      !parts[0].endsWith('%') &&
      parts[1].endsWith('%') &&
      parts[2].endsWith('%') &&
      values[1] >= 0 &&
      values[1] <= 100 &&
      values[2] >= 0 &&
      values[2] <= 100
    );
  return (
    !parts[2].endsWith('%') &&
    values[0] >= 0 &&
    values[0] <= (parts[0].endsWith('%') ? 100 : 1) &&
    values[1] >= 0 &&
    values[1] <= (parts[1].endsWith('%') ? 100 : 1)
  );
}

const officialVariables = {
  color: new Set([
    'white',
    'black',
    'snow',
    'eclipse',
    'background',
    'foreground',
    'surface',
    'surface-foreground',
    'surface-hover',
    'surface-secondary',
    'surface-secondary-foreground',
    'surface-tertiary',
    'surface-tertiary-foreground',
    'overlay',
    'overlay-foreground',
    'muted',
    'default',
    'default-foreground',
    'default-hover',
    'default-soft',
    'default-soft-foreground',
    'default-soft-hover',
    'accent',
    'accent-foreground',
    'accent-hover',
    'accent-soft',
    'accent-soft-foreground',
    'accent-soft-hover',
    'success',
    'success-foreground',
    'success-hover',
    'success-soft',
    'success-soft-foreground',
    'success-soft-hover',
    'warning',
    'warning-foreground',
    'warning-hover',
    'warning-soft',
    'warning-soft-foreground',
    'warning-soft-hover',
    'danger',
    'danger-foreground',
    'danger-hover',
    'danger-soft',
    'danger-soft-foreground',
    'danger-soft-hover',
    'field-background',
    'field-foreground',
    'field-placeholder',
    'field-hover',
    'field-focus',
    'field-border',
    'field-border-hover',
    'field-border-focus',
    'segment',
    'segment-foreground',
    'border',
    'border-secondary',
    'border-tertiary',
    'separator',
    'separator-secondary',
    'separator-tertiary',
    'focus',
    'link',
    'backdrop',
    'background-secondary',
    'background-tertiary',
    'background-inverse',
    'hh-backdrop',
  ]),
  length: new Set([
    'spacing',
    'radius',
    'field-radius',
    'border-width',
    'field-border-width',
    'ring-offset-width',
    'radius-xs',
    'radius-sm',
    'radius-md',
    'radius-lg',
    'radius-xl',
    'radius-2xl',
    'radius-3xl',
    'radius-4xl',
    'text-xs',
    'text-sm',
    'text-base',
    'text-lg',
  ]),
  shadow: new Set(['surface-shadow', 'overlay-shadow', 'field-shadow']),
  number: new Set(['disabled-opacity']),
};

function metricKind(name) {
  if (name.endsWith('-shadow') || name.endsWith('-ring')) return 'shadow';
  if (
    name === 'hh-icon-stroke' ||
    name === 'hh-disabled-opacity' ||
    name === 'hh-message-line-height'
  )
    return 'number';
  return 'length';
}

function variableKind(name, theme) {
  for (const [kind, names] of Object.entries(officialVariables)) {
    if (names.has(name)) return kind;
  }
  if (Object.hasOwn(theme.colors, name)) return 'color';
  return Object.hasOwn(theme.metrics, name) ? metricKind(name) : undefined;
}

// 只解析已知的单值 CSS 语法；不执行表达式，也不接收任意 CSS 声明。
function call(value) {
  const match = value.match(/^([a-z][a-z-]*)\((.*)\)$/i);
  if (!match) return null;
  let depth = 0;
  for (const character of match[2]) {
    if (character === '(' && ++depth > 8) return null;
    if (character === ')' && --depth < 0) return null;
  }
  return depth === 0 ? { name: match[1].toLowerCase(), body: match[2] } : null;
}

function splitValues(value, whitespace = false) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index++) {
    if (value[index] === '(') depth++;
    else if (value[index] === ')') depth--;
    else if (depth === 0 && (whitespace ? /\s/.test(value[index]) : value[index] === ',')) {
      if (!whitespace || index > start) parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (!whitespace || start < value.length) parts.push(value.slice(start).trim());
  return parts;
}

function validVariable(value, kind, theme, depth) {
  const expression = call(value);
  if (expression?.name !== 'var') return false;
  const parts = splitValues(expression.body);
  if (parts.length < 1 || parts.length > 2 || !/^--[a-z][a-z0-9-]*$/.test(parts[0])) return false;
  return (
    variableKind(parts[0].slice(2), theme) === kind &&
    (parts.length === 1 || validValue(parts[1], kind, theme, depth + 1))
  );
}

function mathDimension(value, theme, depth) {
  if (depth > 8) return null;
  const expression = call(value);
  if (!expression) {
    const number = value.match(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(px|rem|em|%)?$/);
    if (!number || Math.abs(Number.parseFloat(value)) > 1000) return null;
    return number[1] ? 1 : 0;
  }
  if (expression.name === 'var') {
    if (validVariable(value, 'length', theme, depth)) return 1;
    return validVariable(value, 'number', theme, depth) ? 0 : null;
  }
  if (['min', 'max', 'clamp'].includes(expression.name)) {
    const parts = splitValues(expression.body);
    if (parts.length < 1 || parts.length > 8 || (expression.name === 'clamp' && parts.length !== 3))
      return null;
    const dimensions = parts.map((part) => parseMath(part, theme, depth + 1));
    return dimensions[0] !== null && dimensions.every((item) => item === dimensions[0])
      ? dimensions[0]
      : null;
  }
  return expression.name === 'calc' ? parseMath(expression.body, theme, depth + 1) : null;
}

function parseMath(value, theme, depth) {
  if (depth > 8) return null;
  let index = 0;
  const space = () => {
    while (/\s/.test(value[index] ?? '') && index < value.length) index++;
  };
  const primary = () => {
    space();
    if (value[index] === '(') {
      index++;
      const dimension = sum();
      space();
      if (value[index++] !== ')') return null;
      return dimension;
    }
    const functionName = value.slice(index).match(/^[a-z][a-z-]*\(/i);
    if (functionName) {
      const start = index;
      index += functionName[0].length;
      let nesting = 1;
      while (index < value.length && nesting) {
        if (value[index] === '(') nesting++;
        if (value[index] === ')') nesting--;
        index++;
      }
      return nesting ? null : mathDimension(value.slice(start, index), theme, depth + 1);
    }
    const number = value.slice(index).match(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:px|rem|em|%)?/);
    if (!number) return null;
    index += number[0].length;
    return mathDimension(number[0], theme, depth + 1);
  };
  const product = () => {
    let left = primary();
    if (left === null) return null;
    while (true) {
      space();
      const operator = value[index];
      if (operator !== '*' && operator !== '/') break;
      index++;
      const right = primary();
      if (right === null || (operator === '/' && right !== 0) || (left === 1 && right === 1))
        return null;
      if (operator === '*') left += right;
    }
    return left;
  };
  const sum = () => {
    let left = product();
    if (left === null) return null;
    while (true) {
      space();
      const operator = value[index];
      if (operator !== '+' && operator !== '-') break;
      if (!/\s/.test(value[index - 1] ?? '') || !/\s/.test(value[index + 1] ?? '')) return null;
      index++;
      const right = product();
      if (right !== left) return null;
    }
    return left;
  };
  const dimension = sum();
  space();
  return index === value.length ? dimension : null;
}

function validColor(value, theme, depth) {
  if (validColorLiteral(value) || ['transparent', 'currentcolor'].includes(value.toLowerCase()))
    return true;
  const expression = call(value);
  if (expression?.name !== 'color-mix') return false;
  const parts = splitValues(expression.body);
  if (parts.length !== 3 || !/^in (?:srgb|srgb-linear|oklab|oklch|hsl)$/.test(parts[0]))
    return false;
  const colors = parts.slice(1).map((part) => {
    const weighted = part.match(/^(.*\S)\s+(\d+(?:\.\d+)?%)$/);
    return {
      value: weighted ? weighted[1] : part,
      weight: weighted ? Number.parseFloat(weighted[2]) : null,
    };
  });
  return (
    !colors.every((color) => color.weight === 0) &&
    colors.every(
      (color) =>
        (color.weight === null || color.weight <= 100) &&
        validValue(color.value, 'color', theme, depth + 1),
    )
  );
}

function validShadow(value, theme, depth) {
  if (value === 'none') return true;
  const shadows = splitValues(value);
  return (
    shadows.length <= 4 &&
    shadows.every((shadow) => {
      let parts = splitValues(shadow, true);
      if (parts[0] === 'inset') parts = parts.slice(1);
      if (parts.at(-1) === 'inset') parts = parts.slice(0, -1);
      if (parts.length < 3 || parts.length > 5) return false;
      const color = parts.pop();
      return (
        validValue(color, 'color', theme, depth + 1) &&
        parts.every((length) => length === '0' || validValue(length, 'length', theme, depth + 1))
      );
    })
  );
}

function validValue(value, kind, theme, depth = 0) {
  if (depth > 8 || !value || value.length > 320 || !/^[a-zA-Z0-9#%().,+*/ _-]+$/.test(value))
    return false;
  if (value.includes('/*') || value.includes('*/')) return false;
  if (validVariable(value, kind, theme, depth)) return true;
  if (kind === 'color') return validColor(value, theme, depth);
  if (kind === 'shadow') return validShadow(value, theme, depth);
  return mathDimension(value, theme, depth) === (kind === 'length' ? 1 : 0);
}

function validMetric(name, value, theme) {
  const kind = metricKind(name);
  if (!validValue(value, kind, theme)) return false;
  if (call(value) || kind === 'shadow') return true;
  const amount = Number.parseFloat(value);
  if (name === 'hh-icon-stroke') return amount >= 0.5 && amount <= 3;
  if (name === 'hh-disabled-opacity') return amount >= 0 && amount <= 1;
  if (name === 'hh-message-line-height') return amount >= 1.2 && amount <= 2;
  if (name === 'hh-chat-content-width')
    return value.endsWith('px') && amount >= 320 && amount <= 1200;
  if (name === 'hh-dialog-width') return value.endsWith('px') && amount >= 480 && amount <= 1200;
  if (!value.endsWith('px')) return amount >= 0 && amount <= 64;
  if (name.startsWith('hh-font-size-')) return amount >= 8 && amount <= 36;
  if (name.includes('height')) return amount >= 20 && amount <= 64;
  if (name === 'hh-icon-size') return amount >= 8 && amount <= 40;
  if (name.includes('radius')) return amount >= 0 && amount <= 40;
  return amount >= 0 && amount <= 160;
}

function checkedTheme(value, current) {
  if (!exactKeys(value, ['colors', 'metrics'])) throw error('请提交完整的颜色和尺寸变量。');
  const theme = { colors: {}, metrics: {} };
  for (const group of ['colors', 'metrics']) {
    const names = Object.keys(current[group]);
    if (!exactKeys(value[group], names)) throw error('变量列表已变化，请重新载入后保存。', 409);
    for (const name of names) {
      const token = value[group][name];
      if (
        typeof token !== 'string' ||
        token.length > 320 ||
        token !== token.trim() ||
        !(group === 'colors'
          ? validValue(token, 'color', current)
          : validMetric(name, token, current))
      )
        throw error(`变量 ${name} 的值不受支持。`);
      theme[group][name] = token;
    }
  }
  return theme;
}

async function gitSource(root, file) {
  if ((await realpath(file)) !== file) return false;
  try {
    const metadata = join(root, '.git');
    const info = await stat(metadata);
    const gitDirectory = info.isDirectory()
      ? metadata
      : resolve(root, (await readFile(metadata, 'utf8')).match(/^gitdir: (.+)\s*$/)?.[1] ?? '');
    if (!info.isDirectory() && gitDirectory === root) return false;
    return (await stat(join(gitDirectory, 'HEAD'))).isFile();
  } catch (failure) {
    if (failure.code === 'ENOENT' || failure.code === 'ENOTDIR') return false;
    throw failure;
  }
}

async function readBody(request) {
  if (!request.headers['content-type']?.startsWith('application/json'))
    throw error('保存请求需要使用 JSON。');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      request.resume();
      throw error('保存内容过大。', 413);
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw error('保存内容不是有效的 JSON。');
  }
}

function localRequest(request, server) {
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') return false;
  const protocol = server.config.server.https ? 'https:' : 'http:';
  let url;
  try {
    url = new URL(`${protocol}//${request.headers.host}`);
  } catch {
    return false;
  }
  return (
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    Number(url.port) === address.port &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress) &&
    (!request.headers.origin || request.headers.origin === url.origin) &&
    request.headers['sec-fetch-site'] !== 'cross-site'
  );
}

/** 仅由本机开发服务器读写固定主题文件，不进入产品服务。 */
export function styleWorkbench() {
  let saving = false;
  return {
    name: 'hh-style-workbench',
    apply: 'serve',
    transformIndexHtml() {
      return [
        {
          tag: 'script',
          injectTo: 'head-prepend',
          children: `if (window.parent !== window && new URLSearchParams(location.search).get('ui-workbench-preview') === '1') {
          Object.defineProperty(window, 'webkit', { value: undefined, configurable: true });
        }`,
        },
      ];
    },
    async configureServer(server) {
      const root = await realpath(
        process.env.HH_UI_SOURCE_ROOT ?? fileURLToPath(new URL('../../..', import.meta.url)),
      );
      const file = join(root, sourceName);
      const load = async () => {
        const source = await readFile(file, 'utf8');
        const parsed = parseSource(source);
        return { ...parsed, source, revision: hash(source), canSave: await gitSource(root, file) };
      };
      const result = ({ theme, revision, canSave }) => ({
        theme,
        revision,
        canSave,
        source: sourceName,
      });
      server.middlewares.use(async (request, response, next) => {
        if (new URL(request.url, 'http://localhost').pathname !== route) return next();
        const send = (status, value) => {
          response.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          response.end(JSON.stringify(value));
        };
        let ownsSave = false;
        try {
          if (!localRequest(request, server)) throw error('仅支持本机同源访问。', 403);
          if (request.method === 'GET') {
            send(200, result(await load()));
            return;
          }
          if (request.method !== 'POST') throw error('不支持此请求方式。', 405);
          if (request.headers['x-hh-style-workbench'] !== '1')
            throw error('请从样式工作台保存。', 403);
          if (saving) throw error('另一个保存正在进行，请稍后重试。', 409);
          saving = true;
          ownsSave = true;
          const current = await load();
          if (!current.canSave) throw error('当前为装配目录，请指定真实源码仓后保存。', 403);
          const body = await readBody(request);
          if (!exactKeys(body, ['theme', 'revision']) || typeof body.revision !== 'string')
            throw error('保存请求缺少主题或源码版本。');
          if (body.revision !== current.revision)
            throw error('源码已被修改，请重新载入后再保存。', 409);
          const theme = checkedTheme(body.theme, current.theme);
          const content =
            current.source.slice(0, current.from) +
            JSON.stringify(theme, null, 2) +
            current.source.slice(current.to);
          const temporary = join(dirname(file), `.theme-${randomUUID()}.tmp`);
          try {
            const info = await stat(file);
            await writeFile(temporary, content, { flag: 'wx', mode: info.mode & 0o777 });
            if (hash(await readFile(file, 'utf8')) !== current.revision)
              throw error('源码已被修改，请重新载入后再保存。', 409);
            await rename(temporary, file);
          } finally {
            await unlink(temporary).catch((failure) => {
              if (failure.code !== 'ENOENT') throw failure;
            });
          }
          send(200, result(await load()));
        } catch (failure) {
          send(failure.status ?? 500, {
            error: failure.status ? failure.message : '无法读取或保存样式源码。',
          });
        } finally {
          if (ownsSave) saving = false;
        }
      });
    },
  };
}
