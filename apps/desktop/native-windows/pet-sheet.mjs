import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(new URL('./app/package.json', import.meta.url));
const sharp = createRequire(require.resolve('@huggingface/transformers'))('sharp');
const input = readFileSync(0);
const sheet = sharp(input, { animated: true, limitInputPixels: 16_000_000 });
const { format, width, height } = await sheet.metadata();
if (!['svg', 'gif'].includes(format) || width * height > 16_000_000)
  throw new Error('invalid_pet_sheet');
process.stdout.write(await sheet.png().toBuffer());
