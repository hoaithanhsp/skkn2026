import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  return {
    server: {
      port: 3000,
      host: '0.0.0.0',
    },
    plugins: [react()],
    define: {
      'process.env.API_KEY': JSON.stringify(env.VITE_GEMINI_API_KEYS),
    },
    resolve: {
      alias: {
        '@': path.resolve('.'),
      }
    },
    build: {
      chunkSizeWarningLimit: 1000,
      rollupOptions: {
        output: {
          manualChunks: {
            'vendor-react': ['react', 'react-dom'],
            'vendor-pdf': ['pdfjs-dist'],
            'vendor-docx': ['docx', 'mammoth'],
            'vendor-markdown': ['react-markdown', 'rehype-katex', 'remark-gfm', 'remark-math']
          }
        }
      }
    }
  };
});