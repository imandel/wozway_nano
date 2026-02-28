import { defineConfig } from 'vite';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

// Get __dirname equivalent in ES modules
const __dirname = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  // Root directory for source files
  root: 'frontend',
  envDir: resolve(__dirname),
  // Public directory for static assets (publisher.js, reader.js)
  publicDir: resolve(__dirname, 'public'),
  
  // Build output directory
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'frontend/index.html'),
        playback: resolve(__dirname, 'frontend/playback.html'),
        publisher: resolve(__dirname, 'frontend/local-publisher.html'),
        test: resolve(__dirname, 'frontend/test.html'),
      }
    }
  },
  
  // Dev server configuration
  server: {
    port: 5173,
    open: false,
    proxy: {
      '/api': 'http://localhost:3002',
      '/playback/': {
        target: 'http://localhost:9996',
        rewrite: (path: string) => path.replace(/^\/playback/, ''),
      },
    },
  },
  
  // Environment variable prefix
  envPrefix: 'VITE_',
});