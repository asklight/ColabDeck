import { buildServerApp } from '../src/app.js';
import { WebSocket } from 'ws';
import type { ServerEvent } from '@colab-deck/shared';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';



const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


describe('Drive automation', () => {
  it('auto-mounts Google Drive via imported rclone credential on runtime connect without manual consent', async () => {
    const dir = makeTempDir('colabdeck-rclone-e2e-');
    const app = await buildServerApp({
      configOverrides: {
        dataDir: dir,
        host: '127.0.0.1',
        port: 0,
        initialMockMode: true,
      },
      startBackground: false,
    });

    const baseHttp = await app.fastify.listen({ host: '127.0.0.1', port: 0 });
    const baseWs = baseHttp.replace(/^http/, 'ws');
    const observedEvents: ServerEvent[] = [];
    const eventWs = new WebSocket(`${baseWs}/ws/events`);
    await new Promise<void>((resolve, reject) => {
      eventWs.once('open', () => resolve());
      eventWs.once('error', reject);
    });
    eventWs.on('message', (raw) => {
      observedEvents.push(JSON.parse(raw.toString()) as ServerEvent);
    });

    try {
      // 1. Import global default rclone token once
      const importRes = await fetch(`${baseHttp}/api/drive/credentials/import-rclone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'E2E Auto-Mount Drive',
          isDefault: true,
          configText: [
            'Paste the following into your remote machine --->',
            '{"access_token":"ya29.mock-drive","token_type":"Bearer","refresh_token":"1//0g-mock-drive-refresh","expiry":"2026-12-17T20:00:00Z"}',
            '<---End paste',
          ].join('\n'),
        }),
      });
      expect(importRes.status).toBe(200);
      const { credential } = (await importRes.json()) as {
        credential: { id: string; isDefault: boolean; source: string; status: string };
      };
      expect(credential.source).toBe('rclone_import');
      expect(credential.isDefault).toBe(true);
      expect(credential.status).toBe('active');

      // 2. Verify settings & credential list never leak token secrets
      const credListRes = await fetch(`${baseHttp}/api/drive/credentials`);
      const credListText = await credListRes.text();
      expect(credListRes.status).toBe(200);
      expect(credListText).not.toContain('1//0g-mock-drive-refresh');
      expect(credListText).not.toContain('ya29.mock-drive');

      // 3. Connect runtime with waitForDriveMount: true -> immediately mounted without /drive/auth-continue
      const connectRes = await fetch(`${baseHttp}/api/runtimes/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          variant: 'GPU',
          accelerator: 'L4',
          fallbackAccelerators: [],
          highMem: false,
          retryOnUnavailable: false,
          waitForDriveMount: true,
        }),
      });
      expect(connectRes.status).toBe(200);
      const { runtime } = (await connectRes.json()) as {
        runtime: {
          id: string;
          driveMounted: boolean;
          workspaceReady?: boolean;
          driveMountMethod?: string;
        };
      };
      expect(runtime.driveMounted).toBe(true);
      expect(runtime.workspaceReady).toBe(true);
      expect(runtime.driveMountMethod).toBe('rclone');

      // 4. Write & read directly on Drive and /content/workspace without any consent prompt
      const writeRes = await fetch(`${baseHttp}/api/drive/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_drive',
          runtimeId: runtime.id,
          path: '/content/drive/MyDrive/ColabDeck/workspace/auto_mounted.txt',
          textContent: 'zero-click-drive-ready',
        }),
      });
      expect(writeRes.status).toBe(200);

      const wsReadRes = await fetch(
        `${baseHttp}/api/drive/download?channel=runtime_ssd&runtimeId=${runtime.id}&path=${encodeURIComponent('/content/workspace/auto_mounted.txt')}`,
      );
      expect(wsReadRes.status).toBe(200);
      expect(await wsReadRes.text()).toBe('zero-click-drive-ready');

      await new Promise((r) => setTimeout(r, 40));
      expect(observedEvents.some((e) => e.type === 'drive.auth_required')).toBe(false);
      expect(
        observedEvents.some(
          (e) =>
            e.type === 'drive.mount_status' &&
            e.runtimeId === runtime.id &&
            e.status === 'mounted' &&
            e.method === 'rclone',
        ),
      ).toBe(true);

      // 5. Update label & delete credential
      const patchRes = await fetch(`${baseHttp}/api/drive/credentials/${credential.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Renamed Auto Drive' }),
      });
      expect(patchRes.status).toBe(200);
      expect(((await patchRes.json()) as { credential: { label: string } }).credential.label).toBe(
        'Renamed Auto Drive',
      );

      const delCredRes = await fetch(`${baseHttp}/api/drive/credentials/${credential.id}`, {
        method: 'DELETE',
      });
      expect(delCredRes.status).toBe(200);
    } finally {
      eventWs.close();
      await app.close();
    }
  });
});
