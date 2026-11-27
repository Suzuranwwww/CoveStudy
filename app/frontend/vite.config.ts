/**
 * Vite 构建与本地开发代理配置。
 *
 * - 开发态将 `/api`、`/assets`、`/uploads` 代理至本地 FastAPI 后端 (`http://127.0.0.1:8501`)；
 * - 生产构建输出至 `dist/`，由后端或桌面启动壳直接托管。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_TARGET = 'http://127.0.0.1:8501';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: BACKEND_TARGET,
        changeOrigin: true,
      },
      '/assets': {
        target: BACKEND_TARGET,
        changeOrigin: true,
      },
      '/uploads': {
        target: BACKEND_TARGET,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
