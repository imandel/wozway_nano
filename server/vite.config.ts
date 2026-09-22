import { defineConfig } from 'vite';
import { resolve } from 'path';
import { fileURLToPath } from 'url';

// Get __dirname equivalent in ES modules
const __dirname = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  // Root directory for source files
  root: 'frontend',
  envDir: resolve(__dirname),
  // Build output directory
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    rollupOptions: {
      input: { main: resolve(__dirname, 'frontend/index.html'), upload: resolve(__dirname, 'frontend/upload.html') }
    }
  },
  
  // Dev server configuration
  server: {
    port: 5173,
    open: false,
    proxy: { '/api': 'http://localhost:3002' },
  },
  
  // Environment variable prefix
  envPrefix: 'VITE_',
});