import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  masterKeyPath: string;
  initialMockMode: boolean;
  envColabClientId: string;
  envColabClientSecret: string;
  envDriveClientId: string;
  envDriveClientSecret: string;
}

function parseEnvFile(envFilePath: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!fs.existsSync(envFilePath)) {
    return result;
  }
  const raw = fs.readFileSync(envFilePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(/^\uFEFF/, '').trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const cwdEnv = path.resolve(process.cwd(), '.env');
  const rootEnv = path.resolve(process.cwd(), '..', '..', '.env');
  const rootFileEnv = rootEnv !== cwdEnv ? parseEnvFile(rootEnv) : {};
  const cwdFileEnv = parseEnvFile(cwdEnv);
  const baseFileEnv = { ...rootFileEnv, ...cwdFileEnv };

  const defaultDataDir = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'),
    'colab-deck',
  );
  const dataDir =
    overrides.dataDir ??
    (process.env.COLAB_DECK_DATA_DIR || baseFileEnv.COLAB_DECK_DATA_DIR || defaultDataDir);
  const dataDirEnv = parseEnvFile(path.join(dataDir, '.env'));

  const getEnv = (key: string): string =>
    process.env[key] ?? baseFileEnv[key] ?? dataDirEnv[key] ?? '';

  const port = overrides.port ?? Number(getEnv('COLAB_DECK_PORT') || 3845);

  return {
    host: overrides.host ?? '127.0.0.1',
    port: Number.isFinite(port) && port >= 0 ? port : 3845,
    dataDir,
    dbPath: overrides.dbPath ?? path.join(dataDir, 'colab-deck.db'),
    masterKeyPath: overrides.masterKeyPath ?? path.join(dataDir, 'master.key'),
    initialMockMode: overrides.initialMockMode ?? getEnv('COLAB_MOCK') === '1',
    envColabClientId: overrides.envColabClientId ?? getEnv('COLAB_OAUTH_CLIENT_ID'),
    envColabClientSecret: overrides.envColabClientSecret ?? getEnv('COLAB_OAUTH_CLIENT_SECRET'),
    envDriveClientId: overrides.envDriveClientId ?? getEnv('DRIVE_OAUTH_CLIENT_ID'),
    envDriveClientSecret: overrides.envDriveClientSecret ?? getEnv('DRIVE_OAUTH_CLIENT_SECRET'),
  };
}
