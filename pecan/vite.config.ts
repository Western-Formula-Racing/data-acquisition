import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import type { Plugin } from "vite";
import { VitePWA } from 'vite-plugin-pwa';
import { execSync } from 'node:child_process';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

function getGitCommit(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf-8' }).trim();
  } catch {
    return 'unknown';
  }
}

// Custom domain: pecan.westernformularacing.org (no base path needed)

// WebSocket server plugin - runs in both development and production
const websocketPlugin = (): Plugin => ({
  name: 'websocket-server',
  configureServer() {
    if (process.env.VITEST) return;
    // Run WebSocket server in development
    startWebSocketServer();
  },
  configurePreviewServer() {
    if (process.env.VITEST) return;
    // Run WebSocket server in preview mode (production testing)
    startWebSocketServer();
  }
});

// Shared WebSocket server function
function startWebSocketServer() {
  // Dynamic import to avoid build-time dependency issues
  import('ws').then(({ WebSocketServer }) => {
    const wss = new WebSocketServer({ port: 9077 });

    // eslint-disable-next-line no-console
    console.log('WebSocket server started on ws://localhost:9080');

    wss.on('connection', (ws) => {
      // eslint-disable-next-line no-console
      console.log('Client connected (Dashboard or Data Sender)');

      ws.on('message', (message) => {
        try {
          const data = JSON.parse(message.toString());
          const messageCount = Array.isArray(data) ? data.length : 1;
          // eslint-disable-next-line no-console
          console.log(`Received ${messageCount} message(s) to broadcast:`, data);

          // Broadcast to all OTHER connected WebSocket clients (not sender)
          wss.clients.forEach(client => {
            if (client !== ws && client.readyState === 1) { // WebSocket.OPEN
              client.send(JSON.stringify(data));
            }
          });
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error('Error parsing WebSocket message:', error);
        }
      });

      ws.on('close', () => {
        // eslint-disable-next-line no-console
        console.log('Client disconnected');
      });

      ws.on('error', (error) => {
        // eslint-disable-next-line no-console
        console.error('WebSocket error:', error);
      });
    });

    // eslint-disable-next-line no-console
    console.log('WebSocket server is running on port 9080');
    // eslint-disable-next-line no-console
    console.log('Data Sender and Dashboard can connect to ws://localhost:9080');
  }).catch((error) => {
    // eslint-disable-next-line no-console
    console.error('Failed to start WebSocket server:', error);
  });
}

// https://vite.dev/config/
// Offers the CAN logs in PECAN_DEV_LOG_DIR to Settings → Simulated data, so a log on the
// machine running the dev server doesn't have to be copied to the browser's device first.
// Dev server only; production builds never include it.
const devLogDir = process.env.PECAN_DEV_LOG_DIR;
const DEV_LOG_EXTENSIONS = new Set(['.csv', '.blf', '.pecan', '.json']);

function listDevLogs(dir: string): { name: string; size: number }[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && DEV_LOG_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
    .map((entry) => ({ name: entry.name, size: statSync(path.join(dir, entry.name)).size }))
    .sort((a, b) => b.name.localeCompare(a.name));
}

const devLogsPlugin = (): Plugin => ({
  name: 'dev-logs',
  apply: 'serve',
  configureServer(server) {
    if (!devLogDir) return;
    server.middlewares.use('/__dev/logs', (req, res) => {
      try {
        const logs = listDevLogs(devLogDir);
        const name = decodeURIComponent((req.url ?? '/').split('?')[0].replace(/^\/+/, ''));
        if (!name) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(logs));
          return;
        }
        // Only a file from the listing, by its bare name.
        if (!logs.some((log) => log.name === name)) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        createReadStream(path.join(devLogDir, name)).pipe(res);
      } catch (error) {
        res.statusCode = 500;
        res.end(String(error));
      }
    });
  },
});

const gitCommit = getGitCommit();

// For developing on a base station Pi: the dev server takes the Pi's base-station config,
// DBC and DBC API from the PECAN it already serves, e.g. PECAN_DEV_BASE_STATION=http://127.0.0.1,
// so the page behaves as it does for hotspot viewers.
const devBaseStation = process.env.PECAN_DEV_BASE_STATION;

export default defineConfig({
  base: '/',
  server: devBaseStation
    ? {
        proxy: {
          '/base-station.json': devBaseStation,
          '/dbc/': devBaseStation,
          '/api/dbc/': devBaseStation,
        },
      }
    : undefined,
  define: {
    __GIT_COMMIT__: JSON.stringify(gitCommit),
  },
  plugins: [
    react(),
    tailwindcss(),
    websocketPlugin(),
    devLogsPlugin(),
    VitePWA({
      registerType: 'autoUpdate',
      devOptions: {
        enabled: true
      },
      manifest: {
        name: 'PECAN Dashboard',
        short_name: 'PECAN',
        description: 'Western Formula Racing Live Telemetry Dashboard',
        theme_color: '#4F2683',
        background_color: '#18181b',
        display: 'standalone',
        icons: [
          {
            src: 'pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png'
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png'
          }
        ]
      },
      workbox: {
        // Increase limit to 10MB to accommodate large visualization libraries
        maximumFileSizeToCacheInBytes: 10 * 1024 * 1024,
        globPatterns: ['**/*.{js,css,html,ico,png,svg,dbc}']
      }
    })
  ],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/plotly.js')) return 'vendor-plotly';
          if (id.includes('node_modules/reactflow') || id.includes('node_modules/@reactflow')) return 'vendor-reactflow';
          if (id.includes('node_modules/@jitsi')) return 'vendor-jitsi';
          if (id.includes('node_modules/firebase')) return 'vendor-firebase';
          if (id.includes('node_modules/recharts') || id.includes('node_modules/d3-')) return 'vendor-charts';
          if (id.includes('node_modules/react-bootstrap') || id.includes('node_modules/bootstrap')) return 'vendor-ui';
          if (id.includes('node_modules/react-dom') || id.includes('node_modules/react/') || id.includes('node_modules/react-router') || id.includes('node_modules/scheduler')) return 'vendor-react';
        },
      },
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test-setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'dist/',
        '**/*.config.{js,ts}',
        '**/test-*.{js,ts}',
        '**/*.d.ts'
      ]
    }
  }
});
