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
}

function parseEnvFile(envFilePath: string): void {
  if (!fs.existsSync(envFilePath)) {
    return;
  }
  const raw = fs.readFileSync(envFilePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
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
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const cwdEnv = path.resolve(process.cwd(), '.env');
  const rootEnv = path.resolve(process.cwd(), '..', '..', '.env');
  parseEnvFile(cwdEnv);
  if (rootEnv !== cwdEnv) {
    parseEnvFile(rootEnv);
  }

  const defaultDataDir = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'),
    'colab-deck',
  );
  const dataDir = overrides.dataDir ?? (process.env.COLAB_DECK_DATA_DIR || defaultDataDir);
  const port = overrides.port ?? Number(process.env.COLAB_DECK_PORT || 3845);

  return {
    host: overrides.host ?? '127.0.0.1',
    port: Number.isFinite(port) && port >= 0 ? port : 3845,
    dataDir,
    dbPath: overrides.dbPath ?? path.join(dataDir, 'colab-deck.db'),
    masterKeyPath: overrides.masterKeyPath ?? path.join(dataDir, 'master.key'),
    initialMockMode: overrides.initialMockMode ?? process.env.COLAB_MOCK === '1',
    envColabClientId:
      overrides.envColabClientId ?? (process.env.COLAB_OAUTH_CLIENT_ID || ''),
    envColabClientSecret:
      overrides.envColabClientSecret ?? (process.env.COLAB_OAUTH_CLIENT_SECRET || ''),
  };
}
