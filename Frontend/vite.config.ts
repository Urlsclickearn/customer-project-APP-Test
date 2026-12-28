import { defineConfig, loadEnv } from 'vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  // const apiProxyTarget = process.env.VITE_API_PROXY_TARGET || env.VITE_API_PROXY_TARGET || 'https://customer-project-backend.cfapps.eu10-005.hana.ondemand.com'
  const apiProxyTarget = process.env.VITE_API_PROXY_TARGET || env.VITE_API_PROXY_TARGET || 'http://localhost:5000'
  // const demandRevenueApiTarget = process.env.VITE_DEMAND_REVENUE_API_PROXY_TARGET || env.VITE_DEMAND_REVENUE_API_PROXY_TARGET || 'https://customer-project-backend.cfapps.eu10-005.hana.ondemand.com'
  const demandRevenueApiTarget = process.env.VITE_DEMAND_REVENUE_API_PROXY_TARGET || env.VITE_DEMAND_REVENUE_API_PROXY_TARGET || 'http://localhost:5000'

  return {
  server: {
    proxy: {
      '/api/demands/revenue-rates': {
        target: demandRevenueApiTarget,
        changeOrigin: true,
      },
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
      },
    },
  },
  preview: {
    allowedHosts: [
      'localhost',
      'customer-project-frontend.cfapps.eu10-005.hana.ondemand.com',
    ],
    proxy: {
      '/api/demands/revenue-rates': {
        target: demandRevenueApiTarget,
        changeOrigin: true,
      },
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
      },
    },
  },
  plugins: [
    {
      name: 'overview-url',
      transformIndexHtml(html) {
        const base = (env.VITE_API_BASE_URL ?? '/api').replace(/\/$/, '')
        const url = base + (base.endsWith('/api') ? '' : '/api') + '/projects/recent?summary=true'
        return html.replace('"__CPM_SUMMARY_URL__"', () => JSON.stringify(url).replace(/</g, '\\u003c'))
      },
    },
    react(),
    babel({ presets: [reactCompilerPreset()] }),
  ],
  }
})
