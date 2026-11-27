import fs from 'node:fs';
import path from 'node:path';

export interface DaemonDiscoveryInfo {
  app: 'colab-deck';
  pid: number;
  host: string;
  port: number;
  url: string;
  exePath: string;
  startedAt: string;
}

export function getDaemonDiscoveryPath(dataDir: string): string {
  return path.join(dataDir, 'daemon.json');
}

export function writeDaemonDiscoveryFile(dataDir: string, info: DaemonDiscoveryInfo): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = getDaemonDiscoveryPath(dataDir);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(info, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readDaemonDiscoveryFile(dataDir: string): DaemonDiscoveryInfo | null {
  const filePath = getDaemonDiscoveryPath(dataDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DaemonDiscoveryInfo>;
    if (
      parsed.app === 'colab-deck' &&
      typeof parsed.port === 'number' &&
      typeof parsed.url === 'string' &&
      typeof parsed.pid === 'number'
    ) {
      return parsed as DaemonDiscoveryInfo;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearDaemonDiscoveryFile(dataDir: string, pid = process.pid): void {
  const filePath = getDaemonDiscoveryPath(dataDir);
  if (!fs.existsSync(filePath)) return;
  try {
    const existing = readDaemonDiscoveryFile(dataDir);
    if (!existing || existing.pid === pid) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Best-effort cleanup
  }
}
