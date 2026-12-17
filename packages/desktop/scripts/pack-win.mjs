import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const releaseDir = path.resolve(desktopRoot, '..', '..', 'release');
const builderBin = path.resolve(
  desktopRoot,
  'node_modules',
  'electron-builder',
  'cli.js',
);

const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabdeck-pack-'));

try {
  const result = spawnSync(
    process.execPath,
    [
      builderBin,
      '--win',
      '--config',
      'electron-builder.json',
      `--config.directories.output=${tmpOutDir}`,
    ],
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
    throw result.error ?? new Error(`Windows build failed (${result.status ?? result.signal})`);
  }

  fs.mkdirSync(releaseDir, { recursive: true });
  for (const entry of fs.readdirSync(tmpOutDir, { withFileTypes: true })) {
    if (entry.isFile() && !entry.name.includes('.__uninstaller.')) {
      fs.copyFileSync(path.join(tmpOutDir, entry.name), path.join(releaseDir, entry.name));
    }
  }

  const srcUnpacked = path.join(tmpOutDir, 'win-unpacked');
  const dstUnpacked = path.join(releaseDir, 'win-unpacked');
  if (fs.existsSync(srcUnpacked)) {
    const staging = fs.mkdtempSync(path.join(releaseDir, '.unpacked-'));
    const next = path.join(staging, 'next');
    const previous = path.join(staging, 'previous');
    try {
      fs.cpSync(srcUnpacked, next, { recursive: true });
      if (fs.existsSync(dstUnpacked)) fs.renameSync(dstUnpacked, previous);
      try {
        fs.renameSync(next, dstUnpacked);
      } catch (error) {
        if (fs.existsSync(previous)) fs.renameSync(previous, dstUnpacked);
        throw error;
      }
      fs.rmSync(previous, { recursive: true, force: true });
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        console.warn(
          `[ColabDeck] File locked (${code}); installer updated. Check win-unpacked and ${staging}.`,
        );
      } else {
        throw err;
      }
    } finally {
      if (!fs.existsSync(previous)) fs.rmSync(staging, { recursive: true, force: true });
    }
  }
} finally {
  try {
    fs.rmSync(tmpOutDir, { recursive: true, force: true });
  } catch {
    // Ignore transient temp dir cleanup lock
  }
}
