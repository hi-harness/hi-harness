import { reportShell } from '@hi-harness/client-sdk';
import { reportPreview } from '../../scripts/build/report-preview.mjs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  build: { outDir: 'dist/site' },
  plugins: [reportPreview(reportShell()), react()],
  resolve: {
    alias: {
      'react-native': 'react-native-web',
    },
    extensions: ['.web.tsx', '.web.ts', '.tsx', '.ts', '.web.js', '.js'],
  },
});
