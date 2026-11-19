import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig(({ mode }) => ({
  plugins: [vue()],
  define: {
    // SuperDoc's docx engine probes process.env even in browser bundles.
    'process.env': JSON.stringify({ NODE_ENV: mode }),
  },
  server: {
    port: 5174,
    strictPort: false,
    // 前端统一走相对路径 /api，由 Vite 代理到 Express，避免 CORS。
    proxy: {
      '/api': {
        target: 'http://localhost:8200',
        changeOrigin: true,
      },
    },
  },
}));
