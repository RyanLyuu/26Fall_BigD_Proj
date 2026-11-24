import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api/agent': { target: 'http://127.0.0.1:8010', changeOrigin: true },
      '/api': { target: 'http://152.136.137.167', changeOrigin: true },
    },
  },
});
