import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerEvent } from '@colab-deck/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { buildServerApp } from '../src/app.js';
import { ColabApiError } from '../src/colab/errors.js';
import { extractTarGzBuffer } from '../src/services/tar-archive.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ColabDeck end-to-end integration', () => {
  it('retains the VM and billing session across failed scheduled renewals and an unconfirmed release', async () => {
    const app = await buildServerApp({
      configOverrides: { dataDir: makeTempDir('colabdeck-renewal-'), initialMockMode: true },
      startBackground: false,
    });
    try {
      const result = await app.fastify.inject({
        method: 'POST', url: '/api/runtimes/connect',
        payload: { variant: 'GPU', accelerator: 'T4', fallbackAccelerators: [], retryOnUnavailable: false },
      });
      expect(result.statusCode).toBe(200);
      const id = result.json().runtime.id;
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      await app.runtimeService.refreshRuntimeConnection(id);
      const renew = vi.spyOn(app.mockAdapter, 'refreshRuntimeConnection')
        .mockRejectedValueOnce(new ColabApiError('INTERNAL_ERROR', 'Bad Request', 400))
        .mockRejectedValueOnce(new ColabApiError('REAUTH_REQUIRED', 'Authentication expired', 401));

      await vi.advanceTimersByTimeAsync(55 * 60_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(renew).toHaveBeenCalledTimes(2);
      expect(app.db.getManagedRuntimeRow(id)).toBeTruthy();
      expect(app.db.getActiveSessionForRuntime(id)).toBeTruthy();
      expect(app.runtimeService.getRecentPreempted()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(renew).toHaveBeenCalledTimes(3);
      expect(Date.parse(app.runtimeService.getRuntime(id)!.tokenExpiresAt)).toBeGreaterThan(Date.now() + 55 * 60_000);

      vi.useRealTimers();
      vi.spyOn(app.mockAdapter, 'deleteRuntime')
        .mockRejectedValueOnce(new ColabApiError('RUNTIME_NOT_FOUND', 'Ambiguous delete response', 404));
      await expect(app.runtimeService.disconnectRuntime(id)).rejects.toMatchObject({ code: 'RUNTIME_NOT_FOUND' });
      expect(app.db.getActiveSessionForRuntime(id)).toBeTruthy();
      await app.runtimeService.disconnectRuntime(id);
      expect(app.runtimeService.getRuntime(id)).toBeNull();
      expect(app.db.getActiveSessionForRuntime(id)).toBeFalsy();
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it('runs full lifecycle: CSRF guard -> fallback connect -> telemetry/kill -> drive mount & file CRUD -> terminal -> release -> ledger export', async () => {
    const dir = makeTempDir('colabdeck-e2e-');
    const app = await buildServerApp({
      configOverrides: {
        dataDir: dir,
        host: '127.0.0.1',
        port: 0,
        initialMockMode: true,
      },
      startBackground: false,
    });

    const address = await app.fastify.listen({ host: '127.0.0.1', port: 0 });
    const baseHttp = address;
    const baseWs = address.replace(/^http/, 'ws');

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
      // 1. CSRF / Origin security check blocks untrusted origins
      const badOriginRes = await fetch(`${baseHttp}/api/accounts/refresh-ccu`, {
        method: 'POST',
        headers: { Origin: 'https://malicious.example.com' },
      });
      expect(badOriginRes.status).toBe(403);

      // 2. Multi-account listing
      const accountsRes = await fetch(`${baseHttp}/api/accounts`);
      expect(accountsRes.status).toBe(200);
      const accountsJson = (await accountsRes.json()) as {
        accounts: Array<{ id: string; email: string }>;
      };
      expect(accountsJson.accounts.length).toBeGreaterThanOrEqual(2);

      // 3. Connect runtime with fallback chain (A100 unavailable -> falls back to L4)
      app.mockAdapter.setSimulatedUnavailable(['A100']);
      const connectRes = await fetch(`${baseHttp}/api/runtimes/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          variant: 'GPU',
          accelerator: 'A100',
          fallbackAccelerators: ['L4', 'T4'],
          highMem: false,
          retryOnUnavailable: false,
        }),
      });
      expect(connectRes.status).toBe(200);
      const { runtime } = (await connectRes.json()) as {
        runtime: { id: string; accountId: string; accelerator: string };
      };
      expect(runtime.accelerator).toBe('L4');

      // 4. Telemetry & CUDA process kill (protected PID rejected, training PID killed)
      const teleRes = await fetch(`${baseHttp}/api/runtimes/${runtime.id}/telemetry?fresh=1`);
      expect(teleRes.status).toBe(200);
      const teleJson = (await teleRes.json()) as {
        latest: { gpus: Array<{ name: string }>; processes: Array<{ pid: number; protected: boolean }> };
      };
      expect(teleJson.latest.gpus.length).toBe(1);
      expect(teleJson.latest.processes.some((p) => p.pid === 2401)).toBe(true);

      const killProtected = await fetch(
        `${baseHttp}/api/runtimes/${runtime.id}/processes/1/kill`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ signal: 'SIGTERM' }),
        },
      );
      expect(killProtected.status).toBe(400);

      const killTrain = await fetch(
        `${baseHttp}/api/runtimes/${runtime.id}/processes/2401/kill`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ signal: 'SIGTERM' }),
        },
      );
      expect(killTrain.status).toBe(200);
      const afterKill = (await killTrain.json()) as {
        telemetry: { processes: Array<{ pid: number }> };
      };
      expect(afterKill.telemetry.processes.some((p) => p.pid === 2401)).toBe(false);

      // 5. Drive dfs_ephemeral mount + file upload/preview/download/rename/delete
      const mountRes = await fetch(`${baseHttp}/api/runtimes/${runtime.id}/drive/mount`, {
        method: 'POST',
      });
      expect(mountRes.status).toBe(200);
      const mountData = (await mountRes.json()) as { status: string; consentUrl: string };
      expect(mountData.status).toBe('auth_required');
      expect(mountData.consentUrl).toContain('accounts.google.com');

      const repeatedMount = await fetch(`${baseHttp}/api/runtimes/${runtime.id}/drive/mount`, {
        method: 'POST',
      });
      expect(await repeatedMount.json()).toEqual(mountData);

      const contRes = await fetch(
        `${baseHttp}/api/runtimes/${runtime.id}/drive/auth-continue`,
        { method: 'POST' },
      );
      expect(contRes.status).toBe(200);

      const uploadDriveRes = await fetch(`${baseHttp}/api/drive/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_drive',
          runtimeId: runtime.id,
          path: '/content/drive/MyDrive/datasets/demo/e2e_marker.txt',
          textContent: 'colabdeck-drive-ok',
        }),
      });
      expect(uploadDriveRes.status).toBe(200);

      const previewRes = await fetch(
        `${baseHttp}/api/drive/preview?channel=runtime_drive&runtimeId=${runtime.id}&path=${encodeURIComponent('/content/drive/MyDrive/datasets/demo/e2e_marker.txt')}`,
      );
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as { textContent: string };
      expect(preview.textContent).toBe('colabdeck-drive-ok');

      // 5b. Multipart streaming single-file upload + transfer events
      const singleForm = new FormData();
      singleForm.append('transferId', 'e2e-single-1');
      singleForm.append('channel', 'runtime_ssd');
      singleForm.append('runtimeId', runtime.id);
      singleForm.append('dirPath', '/content/workspace');
      const singlePayload = 'streaming-single-file-payload-12345';
      singleForm.append('totalBytes', String(Buffer.byteLength(singlePayload)));
      singleForm.append('file', new Blob([singlePayload], { type: 'text/plain' }), 'streamed.txt');

      const singleUploadRes = await fetch(`${baseHttp}/api/drive/upload`, {
        method: 'POST',
        body: singleForm,
      });
      expect(singleUploadRes.status).toBe(200);
      const singleJson = (await singleUploadRes.json()) as {
        ok: boolean;
        path: string;
        transferId: string;
      };
      expect(singleJson.ok).toBe(true);
      expect(singleJson.path).toBe('/content/workspace/streamed.txt');
      expect(singleJson.transferId).toBe('e2e-single-1');

      const singlePreviewRes = await fetch(
        `${baseHttp}/api/drive/preview?channel=runtime_ssd&runtimeId=${runtime.id}&path=${encodeURIComponent('/content/workspace/streamed.txt')}`,
      );
      expect(singlePreviewRes.status).toBe(200);
      const singlePreview = (await singlePreviewRes.json()) as { textContent: string };
      expect(singlePreview.textContent).toBe(singlePayload);

      // 5c. Multi-file nested folder bundle upload (tar.gz pack -> chunked upload -> remote extract)
      const bundleForm = new FormData();
      bundleForm.append('transferId', 'e2e-bundle-1');
      bundleForm.append('channel', 'runtime_ssd');
      bundleForm.append('runtimeId', runtime.id);
      bundleForm.append('dirPath', '/content');
      bundleForm.append('bundleName', 'project (2 个文件)');
      bundleForm.append(
        'manifest',
        JSON.stringify(['project/train.py', 'project/数据/config.yaml']),
      );
      bundleForm.append(
        'files',
        new Blob(['print("bundle train")\n'], { type: 'text/x-python' }),
        'train.py',
      );
      bundleForm.append(
        'files',
        new Blob(['epochs: 10\n'], { type: 'text/yaml' }),
        'config.yaml',
      );

      const bundleRes = await fetch(`${baseHttp}/api/drive/upload-bundle`, {
        method: 'POST',
        body: bundleForm,
      });
      expect(bundleRes.status).toBe(200);
      const bundleJson = (await bundleRes.json()) as {
        ok: boolean;
        targetDir: string;
        fileCount: number;
        transferId: string;
      };
      expect(bundleJson.ok).toBe(true);
      expect(bundleJson.targetDir).toBe('/content');
      expect(bundleJson.fileCount).toBe(2);
      expect(bundleJson.transferId).toBe('e2e-bundle-1');

      const trainPreviewRes = await fetch(
        `${baseHttp}/api/drive/preview?channel=runtime_ssd&runtimeId=${runtime.id}&path=${encodeURIComponent('/content/project/train.py')}`,
      );
      expect(trainPreviewRes.status).toBe(200);
      expect(((await trainPreviewRes.json()) as { textContent: string }).textContent).toBe(
        'print("bundle train")\n',
      );

      const cfgPreviewRes = await fetch(
        `${baseHttp}/api/drive/preview?channel=runtime_ssd&runtimeId=${runtime.id}&path=${encodeURIComponent('/content/project/数据/config.yaml')}`,
      );
      expect(cfgPreviewRes.status).toBe(200);
      expect(((await cfgPreviewRes.json()) as { textContent: string }).textContent).toBe(
        'epochs: 10\n',
      );

      const contentListRes = await fetch(
        `${baseHttp}/api/drive/files?channel=runtime_ssd&runtimeId=${runtime.id}&path=/content`,
      );
      expect(contentListRes.status).toBe(200);
      expect(contentListRes.headers.get('cache-control')).toContain('no-store');
      const contentEntries = ((await contentListRes.json()) as { entries: Array<{ name: string }> })
        .entries;
      expect(contentEntries.some((e) => e.name.endsWith('.tar.gz'))).toBe(false);
      expect(contentEntries.some((e) => e.name === 'project')).toBe(true);

      // 5d. Protected root delete blocked & non-empty folder delete succeeds
      const blockedDelRes = await fetch(`${baseHttp}/api/drive/files`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_ssd',
          runtimeId: runtime.id,
          path: '/content/workspace',
        }),
      });
      expect(blockedDelRes.status).toBe(400);

      // 5e. Create directory, rename file/directory with descendants, conflict/protected checks, and folder tar.gz download
      const mkdirRes = await fetch(`${baseHttp}/api/drive/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_ssd',
          runtimeId: runtime.id,
          path: '/content/new-folder',
        }),
      });
      expect(mkdirRes.status).toBe(200);

      const mkdirDupRes = await fetch(`${baseHttp}/api/drive/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_ssd',
          runtimeId: runtime.id,
          path: '/content/new-folder',
        }),
      });
      expect(mkdirDupRes.status).toBe(409);

      const renameFileRes = await fetch(`${baseHttp}/api/drive/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_ssd',
          runtimeId: runtime.id,
          path: '/content/project/数据/config.yaml',
          newPath: '/content/project/数据/config-v2.yaml',
        }),
      });
      expect(renameFileRes.status).toBe(200);

      const renameDirRes = await fetch(`${baseHttp}/api/drive/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_ssd',
          runtimeId: runtime.id,
          path: '/content/project',
          newPath: '/content/project-renamed',
        }),
      });
      expect(renameDirRes.status).toBe(200);

      const renameConflictRes = await fetch(`${baseHttp}/api/drive/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_ssd',
          runtimeId: runtime.id,
          path: '/content/project-renamed',
          newPath: '/content/new-folder',
        }),
      });
      expect(renameConflictRes.status).toBe(409);

      const renameProtectedRes = await fetch(`${baseHttp}/api/drive/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_ssd',
          runtimeId: runtime.id,
          path: '/content/workspace',
          newPath: '/content/workspace-2',
        }),
      });
      expect(renameProtectedRes.status).toBe(400);

      const dlDirRes = await fetch(
        `${baseHttp}/api/drive/download-dir?channel=runtime_ssd&runtimeId=${runtime.id}&path=${encodeURIComponent('/content/project-renamed')}`,
      );
      expect(dlDirRes.status).toBe(200);
      expect(dlDirRes.headers.get('content-type')).toContain('application/gzip');
      expect(dlDirRes.headers.get('content-disposition')).toContain('project-renamed.tar.gz');
      const archiveBuf = Buffer.from(await dlDirRes.arrayBuffer());
      const archivedEntries = extractTarGzBuffer(archiveBuf);
      expect(archivedEntries.some((item) => item.relativePath === '数据/config-v2.yaml')).toBe(true);

      const folderDelRes = await fetch(`${baseHttp}/api/drive/files`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_ssd',
          runtimeId: runtime.id,
          path: '/content/project-renamed',
        }),
      });
      expect(folderDelRes.status).toBe(200);

      const contentAfterDelRes = await fetch(
        `${baseHttp}/api/drive/files?channel=runtime_ssd&runtimeId=${runtime.id}&path=/content`,
      );
      expect(contentAfterDelRes.status).toBe(200);
      const afterDelEntries = (
        (await contentAfterDelRes.json()) as { entries: Array<{ name: string }> }
      ).entries;
      expect(afterDelEntries.some((e) => e.name === 'project-renamed')).toBe(false);
      expect(afterDelEntries.some((e) => e.name === 'new-folder')).toBe(true);

      const transfersRes = await fetch(`${baseHttp}/api/drive/transfers?runtimeId=${runtime.id}`);
      expect(transfersRes.status).toBe(200);
      const transfersJson = (await transfersRes.json()) as {
        transfers: Array<{ id: string; mode: string; status: string }>;
      };
      expect(
        transfersJson.transfers.some(
          (t) =>
            t.id === 'e2e-bundle-1' &&
            t.mode === 'archive_bundle' &&
            t.status === 'completed',
        ),
      ).toBe(true);

      await new Promise((r) => setTimeout(r, 40));
      const bundleStatuses = observedEvents
        .filter((e) => e.type === 'transfer.updated' && e.task.id === 'e2e-bundle-1')
        .map((e) => (e as Extract<ServerEvent, { type: 'transfer.updated' }>).task.status);
      expect(bundleStatuses).toContain('packing');
      expect(bundleStatuses).toContain('uploading');
      expect(bundleStatuses).toContain('extracting');
      expect(bundleStatuses).toContain('completed');
      expect(
        observedEvents.some(
          (e) =>
            e.type === 'transfer.updated' &&
            e.task.id === 'e2e-single-1' &&
            e.task.status === 'completed',
        ),
      ).toBe(true);

      // 6. Web Terminal echo via /ws/terminal/:id
      const termWs = new WebSocket(`${baseWs}/ws/terminal/${runtime.id}`);
      await new Promise<void>((resolve, reject) => {
        termWs.once('open', () => resolve());
        termWs.once('error', reject);
      });
      const termOutput = await new Promise<string>((resolve) => {
        let collected = '';
        termWs.on('message', (msg) => {
          const parsed = JSON.parse(msg.toString()) as { data?: string };
          collected += parsed.data ?? '';
          if (collected.includes('E2E_TERMINAL_OK')) {
            resolve(collected);
          }
        });
        setTimeout(() => {
          termWs.send(JSON.stringify({ data: 'echo E2E_TERMINAL_OK\r' }));
        }, 40);
      });
      expect(termOutput).toContain('E2E_TERMINAL_OK');
      termWs.close();

      // 7. Release runtime and verify ledger CSV export
      const delRes = await fetch(`${baseHttp}/api/runtimes/${runtime.id}?reason=manual_release`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);

      const listAfterRes = await fetch(`${baseHttp}/api/runtimes`);
      const listAfterJson = (await listAfterRes.json()) as { runtimes: Array<{ id: string }> };
      expect(listAfterJson.runtimes.some((r) => r.id === runtime.id)).toBe(false);

      const csvRes = await fetch(`${baseHttp}/api/ledger/export?format=csv`);
      expect(csvRes.status).toBe(200);
      const csvText = await csvRes.text();
      expect(csvText).toContain(runtime.id);
      expect(csvText).toContain('manual_release');

      const consentEvents = observedEvents.filter((e) => e.type === 'drive.auth_required');
      expect(consentEvents.length).toBeGreaterThanOrEqual(2);
      expect(consentEvents.filter((e) => e.isNewRequest)).toHaveLength(1);
    } finally {
      eventWs.close();
      await app.close();
    }
  });

  it('persists /content/workspace across runtime preemption and emits runtime.preempted', async () => {
    const dir = makeTempDir('colabdeck-preempt-e2e-');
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
      const c1 = await fetch(`${baseHttp}/api/runtimes/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          variant: 'GPU',
          accelerator: 'L4',
          fallbackAccelerators: [],
          highMem: false,
          retryOnUnavailable: false,
        }),
      });
      const { runtime: rt1 } = (await c1.json()) as {
        runtime: { id: string; accountId: string; accelerator: string };
      };

      await fetch(`${baseHttp}/api/runtimes/${rt1.id}/drive/mount`, { method: 'POST' });
      await fetch(`${baseHttp}/api/runtimes/${rt1.id}/drive/auth-continue`, { method: 'POST' });

      const saveCkpt = await fetch(`${baseHttp}/api/drive/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'runtime_ssd',
          runtimeId: rt1.id,
          path: '/content/workspace/ckpt_step_500.pt',
          textContent: 'checkpoint-weights-v500',
        }),
      });
      expect(saveCkpt.status).toBe(200);

      // Simulate unexpected Google VM preemption
      await app.runtimeService.handleRuntimePreempted(rt1.id);
      await new Promise((r) => setTimeout(r, 40));

      const preemptEvt = observedEvents.find(
        (e): e is Extract<ServerEvent, { type: 'runtime.preempted' }> =>
          e.type === 'runtime.preempted' && e.notice.runtimeId === rt1.id,
      );
      expect(preemptEvt).toBeDefined();
      expect(preemptEvt?.notice.accelerator).toBe('L4');

      // Connect replacement runtime on same account and restore workspace
      const c2 = await fetch(`${baseHttp}/api/runtimes/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: rt1.accountId,
          variant: 'GPU',
          accelerator: 'L4',
          fallbackAccelerators: [],
          highMem: false,
          retryOnUnavailable: false,
        }),
      });
      expect(c2.status).toBe(200);
      const { runtime: rt2 } = (await c2.json()) as { runtime: { id: string } };

      const mount2 = await fetch(`${baseHttp}/api/runtimes/${rt2.id}/drive/mount`, {
        method: 'POST',
      });
      expect(((await mount2.json()) as { status: string }).status).toBe('mounted');

      const restoredRes = await fetch(
        `${baseHttp}/api/drive/download?channel=runtime_ssd&runtimeId=${rt2.id}&path=${encodeURIComponent('/content/workspace/ckpt_step_500.pt')}`,
      );
      expect(restoredRes.status).toBe(200);
      expect(await restoredRes.text()).toBe('checkpoint-weights-v500');
    } finally {
      eventWs.close();
      await app.close();
    }
  });
});
