import path from 'path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Không dùng `define` để nhúng API key vào mã client (trước đây: process.env.API_KEY).
// Lưu ý: mọi biến VITE_* vẫn bị đóng gói vào JS gửi xuống trình duyệt — muốn giấu key phải dùng proxy phía server.
export default defineConfig(() => {
  return {
    server: {
      port: 3000,
      host: '0.0.0.0',
    },
    plugins: [react()],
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
            'vendor-markdown': ['react-markdown', 'rehype-katex', 'remark-gfm', 'remark-math', 'katex']
          }
        }
      }
    }
  };
});