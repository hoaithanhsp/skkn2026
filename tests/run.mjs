// Đóng gói tests/logic.test.ts bằng esbuild (có sẵn cùng Vite) rồi chạy bằng Node.
// Cách dùng: npm test
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = mkdtempSync(join(tmpdir(), 'skkn-tests-'));
const outFile = join(outDir, 'logic.test.mjs');

try {
  await build({
    entryPoints: [join(root, 'tests', 'logic.test.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: outFile,
    logLevel: 'error',
    // Key giả để kiểm thử key hệ thống (.env) — không phải key thật
    define: {
      'import.meta.env': JSON.stringify({
        VITE_GEMINI_API_KEYS: 'AIzaSyTEST_ENV_KEY_000000000000000001,AIzaSyTEST_ENV_KEY_000000000000000002',
        VITE_AGENT_PLATFORM_API_KEYS: '',
      }),
    },
    banner: { js: `import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);` },
  });
  process.env.SKKN_ROOT = root;
  await import(pathToFileURL(outFile).href);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
