import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
await build({
  absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
  entryPoints: ['web/analysis-entry.mjs'], outfile: 'dist-worker/analysis.cjs',
  platform: 'node', format: 'cjs', target: 'node20', bundle: true,
  define: { 'import.meta.env': JSON.stringify({ MODE: 'web-worker', DEV: false }), 'process.env.NODE_ENV': '"production"' },
});
