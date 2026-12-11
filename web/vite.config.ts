import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

const backend = 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [vue()],
  server: {
    proxy: {
      '/api': backend,
      '/store': backend,
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
