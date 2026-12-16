import { defineConfig } from 'vite'

/* global process */
const apiPort = process.env.PORT || process.env.API_PORT || 3001
const pythonPort = process.env.PYTHON_PORT || 3002
const webPort = process.env.WEB_PORT || 5173
const swarmPort = process.env.SWARM_API_PORT || 4100

export default defineConfig({
  server: {
    port: Number(webPort),
    proxy: {
      '/api': `http://localhost:${apiPort}`,
      '/satellite': {
        target: `http://localhost:${pythonPort}`,
        rewrite: (path) => path.replace(/^\/satellite/, '')
      },
      // One origin policy for the dashboard: swarm-api is proxied like /api
      // instead of being called cross-origin from the browser (board #493 F2).
      '/swarm': {
        target: `http://localhost:${swarmPort}`,
        rewrite: (path) => path.replace(/^\/swarm/, '/api/swarm')
      }
    }
  }
})
