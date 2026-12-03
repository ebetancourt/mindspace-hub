import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '../..', '')
  const api = `http://localhost:${env.PORT ?? 3060}`
  // Same origin in dev, so the session cookie and CSRF rules match production. ws: the live sign-in's WebSocket.
  return { plugins: [react(), tailwindcss()], server: { proxy: { '/v1': { target: api, ws: true }, '/health': api } } }
})
