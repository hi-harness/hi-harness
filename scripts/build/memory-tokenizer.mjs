import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const memory = fileURLToPath(new URL('../../packages/memory/', import.meta.url));
const require = createRequire(join(memory, 'package.json'));
const transformers = dirname(dirname(require.resolve('@huggingface/transformers')));
const jinja = dirname(
  dirname(createRequire(join(transformers, 'package.json')).resolve('@huggingface/jinja')),
);

// Remote configurations only call encode(). Keep the pinned preprocessing
// implementation while excluding the Tensor path and its inference imports.
await build({
  stdin: {
    contents: 'export { AutoTokenizer } from "./tokenizers.js"; export { env } from "./env.js";',
    resolveDir: join(transformers, 'src'),
  },
  outfile: join(memory, 'dist/tokenizer-only.mjs'),
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'esm',
  plugins: [
    {
      name: 'tokenizer-only',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/utils\/tensor\.js$/ }, () => ({
          path: 'tensor',
          namespace: 'tokenizer-only',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'tokenizer-only' }, () => ({
          contents:
            'export class Tensor { constructor() { throw Error("Tokenizer only supports encode()"); } }',
        }));
      },
    },
  ],
});

const licenses = await Promise.all([
  readFile(join(transformers, 'LICENSE'), 'utf8'),
  readFile(join(jinja, 'LICENSE'), 'utf8'),
]);
await writeFile(
  join(memory, 'dist/tokenizer-only.licenses.txt'),
  '@huggingface/transformers\n\n' + licenses[0] + '\n\n@huggingface/jinja\n\n' + licenses[1],
);
