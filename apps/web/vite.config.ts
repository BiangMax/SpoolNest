import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [vue()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // 开发后端端口与 apps/server/src/index.ts 一致，可通过 PORT 环境变量改端口
    //（例如本机其他程序占用 4310 时：PORT=4311 npm run dev）。
    proxy: { '/api': `http://127.0.0.1:${process.env.PORT || 4310}` },
  },
  build: { outDir: '../../dist/web', emptyOutDir: true },
});
