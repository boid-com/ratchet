import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vite'

/** The API/WebSocket server the dev server proxies to (`npm run dev` starts both). */
const API = process.env.RATCHET_UI_API ?? 'http://127.0.0.1:8780'

export default defineConfig({
  plugins: [svelte()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': API,
      '/ws': { target: API, ws: true },
    },
  },
  build: {
    target: 'es2023',
    sourcemap: false,
  },
})
