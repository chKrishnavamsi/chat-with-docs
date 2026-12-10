// Compiles the API to dist/ so that it runs on plain Node.
import { copyFile, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const { dependencies } = JSON.parse(await readFile('package.json', 'utf8'));

await rm('dist', { recursive: true, force: true });
await build({
  // The embedder on its own too: npm start uses it to fetch the model before serving.
  entryPoints: ['src/server.ts', 'src/ingest/extract-thread.ts', 'src/ingest/embedder.ts'],
  outdir: 'dist',
  // Flat: the server finds the thread and the schema next to itself.
  entryNames: '[name]',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // The shared package is TypeScript source, so it is compiled in; everything else is installed.
  external: [...Object.keys(dependencies).filter((name) => name !== '@cwyd/shared'), 'zod'],
  logLevel: 'warning',
});
await copyFile('src/db/schema.sql', 'dist/schema.sql');
