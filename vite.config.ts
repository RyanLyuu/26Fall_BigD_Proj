import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  server: {
    proxy: {
      // Keep Agent and analysis data on the same server during frontend development.
      ...(mode === 'local-agent' ? {
        '/api/agent': {
          target: 'http://127.0.0.1:8010',
          changeOrigin: true,
          configure(proxy) {
            proxy.on('error', (_error, _request, response) => {
              if ('writeHead' in response && !response.headersSent && !response.writableEnded) {
                response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                response.end(JSON.stringify({ detail: '本地 Agent 服务未启动或无法连接。' }));
              }
            });
          },
        },
      } : {}),
      '/api': { target: 'http://152.136.137.167', changeOrigin: true },
    },
  },
}));
