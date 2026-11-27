import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const outDir = path.join(desktopRoot, 'dist-app');

const sharedOptions = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  sourcemap: true,
  logLevel: 'info',
  external: ['electron', 'bufferutil', 'utf-8-validate'],
};

await esbuild.build({
  ...sharedOptions,
  entryPoints: [path.join(desktopRoot, 'src', 'main.ts')],
  outfile: path.join(outDir, 'main.cjs'),
});

await esbuild.build({
  ...sharedOptions,
  entryPoints: [path.join(desktopRoot, 'src', 'mcp-bridge.ts')],
  outfile: path.join(outDir, 'mcp-bridge.cjs'),
});

console.log('[ColabDeck] Bundled main.cjs and mcp-bridge.cjs into', outDir);
