import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In dev, /api/* is proxied to the Express server (same as nginx does in Docker).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.API_URL ?? 'http://localhost:8080',
        rewrite: (p) => p.replace(/^\/api/, ''),
      },
    },
  },
});
