import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const builderBin = path.resolve(
  desktopRoot,
  'node_modules',
  'electron-builder',
  'cli.js',
);

const result = spawnSync(
  process.execPath,
  [builderBin, '--win', '--config', 'electron-builder.json'],
  {
    cwd: desktopRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    },
  },
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
