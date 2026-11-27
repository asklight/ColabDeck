import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerEvent } from '@colab-deck/shared';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildServerApp } from '../src/app.js';
import { CodexIntegrationService } from '../src/services/codex-integration.js';
import { cleanTerminalOutput, extractTrainingMetrics } from '../src/utils/terminal-cleaner.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Terminal output cleaning & training metric extraction', () => {
  it('collapses tqdm carriage-return progress bars and strips ANSI escape sequences', () => {
    const raw =
      '\x1b[32mStarting training...\x1b[0m\r\n' +
      'Epoch 1:  10%|█         | 10/100\r' +
      'Epoch 1:  50%|█████     | 50/100\r' +
      'Epoch 1: 100%|██████████| 100/100 [00:12<00:00, loss=0.3125, lr=1e-4]\r\n' +
      'val_loss: 0.2890, val_acc: 91.4%\r\n';

    const cleaned = cleanTerminalOutput(raw);
    expect(cleaned).not.toContain('\x1b[');
    expect(cleaned).not.toContain('10%|');
    expect(cleaned).not.toContain('50%|');
    expect(cleaned).toContain('Epoch 1: 100%|██████████| 100/100');
    expect(cleaned).toContain('Starting training...');

    const metrics = extractTrainingMetrics(cleaned);
    expect(metrics.epoch).toBe('1');
    expect(metrics.loss).toBe(0.3125);
    expect(metrics.val_loss).toBe(0.289);
    expect(metrics.lr).toBe(0.0001);
    expect(metrics.acc).toBe('91.4%');
    expect(metrics.progress).toBe('100%');
  });
});

describe('Shared terminal, background exec, training watch & local file sync', () => {
  it('shares live terminal across API & WebSocket clients, runs background exec, watches training, and syncs folders', async () => {
    const dataDir = makeTempDir('colabdeck-auto-data-');
    const codexHome = makeTempDir('colabdeck-auto-codex-');
    const localProj = makeTempDir('colabdeck-local-proj-');
    const downloadDir = makeTempDir('colabdeck-dl-');

    // Create sample local project with files that should be ignored
    fs.mkdirSync(path.join(localProj, 'src'), { recursive: true });
    fs.mkdirSync(path.join(localProj, '.git'), { recursive: true });
    fs.mkdirSync(path.join(localProj, 'node_modules', 'dep'), { recursive: true });
    fs.mkdirSync(path.join(localProj, '__pycache__'), { recursive: true });
    fs.mkdirSync(path.join(localProj, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(localProj, 'train.py'), 'print("hello colab")\n', 'utf8');
    fs.writeFileSync(path.join(localProj, 'src', 'model.py'), 'class Net:\n    pass\n', 'utf8');
    fs.writeFileSync(path.join(localProj, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(path.join(localProj, 'node_modules', 'dep', 'index.js'), 'x', 'utf8');
    fs.writeFileSync(path.join(localProj, '__pycache__', 'train.cpython.pyc'), 'pyc', 'utf8');
    fs.writeFileSync(path.join(localProj, '.venv', 'bin', 'python'), 'bin', 'utf8');
    fs.writeFileSync(path.join(localProj, 'extra.pyc'), 'pyc', 'utf8');

    const app = await buildServerApp({
      configOverrides: {
        dataDir,
        dbPath: path.join(dataDir, 'colab-deck.db'),
        masterKeyPath: path.join(dataDir, 'master.key'),
        port: 0,
        initialMockMode: true,
      },
      codexHome,
      startBackground: false,
    });

    await app.fastify.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.fastify.server.address() as { port: number }).port;
    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;

    const observedEvents: ServerEvent[] = [];
    const eventWs = new WebSocket(`${baseWs}/ws/events`);
    eventWs.on('message', (raw) => {
      try {
        observedEvents.push(JSON.parse(raw.toString()) as ServerEvent);
      } catch {
        // ignore
      }
    });
    await new Promise<void>((resolve) => eventWs.once('open', () => resolve()));

    try {
      // Connect mock runtime
      const connRes = await fetch(`${baseHttp}/api/runtimes/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accelerator: 'L4', variant: 'GPU' }),
      });
      expect(connRes.status).toBe(200);
      const { runtime } = (await connRes.json()) as { runtime: { id: string } };

      // 1. Codex sends terminal command BEFORE UI window attaches
      const send1 = await fetch(`${baseHttp}/api/runtimes/${runtime.id}/terminal/send`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-colabdeck-mcp-tool': 'terminal_send',
        },
        body: JSON.stringify({ command: 'echo CODEX_FIRST_CMD', waitMs: 120 }),
      });
      expect(send1.status).toBe(200);
      const send1Json = (await send1.json()) as { output: string; nextSeq: number };
      expect(send1Json.output).toContain('CODEX_FIRST_CMD');

      // 2. Attach desktop UI WebSocket late -> should replay historical output AND receive live updates
      const uiWs = new WebSocket(`${baseWs}/ws/terminal/${runtime.id}`);
      let uiCollected = '';
      uiWs.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString()) as { data?: string };
        if (parsed.data) uiCollected += parsed.data;
      });
      await new Promise<void>((resolve) => uiWs.once('open', () => resolve()));
      await new Promise((r) => setTimeout(r, 80));
      expect(uiCollected).toContain('CODEX_FIRST_CMD');

      // Send a second command via API -> UI sees it live too!
      const send2 = await fetch(`${baseHttp}/api/runtimes/${runtime.id}/terminal/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo SHARED_SCREEN_SYNC', waitMs: 100 }),
      });
      expect(send2.status).toBe(200);
      await new Promise((r) => setTimeout(r, 80));
      expect(uiCollected).toContain('SHARED_SCREEN_SYNC');

      // Incremental terminal output read using sinceSeq
      const incRead = await fetch(
        `${baseHttp}/api/runtimes/${runtime.id}/terminal/output?sinceSeq=${send1Json.nextSeq}`,
      );
      const incJson = (await incRead.json()) as { output: string; activeClients: number };
      expect(incJson.output).toContain('SHARED_SCREEN_SYNC');
      expect(incJson.output).not.toContain('CODEX_FIRST_CMD');
      expect(incJson.activeClients).toBe(1);

      // 2b. Opening a second terminal tab with ?sessionId=tab-2 gets an isolated clean shell
      const tab2Ws = new WebSocket(`${baseWs}/ws/terminal/${runtime.id}?sessionId=tab-2`);
      let tab2Collected = '';
      tab2Ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString()) as { data?: string };
        if (parsed.data) tab2Collected += parsed.data;
      });
      await new Promise<void>((resolve) => tab2Ws.once('open', () => resolve()));
      await new Promise((r) => setTimeout(r, 80));
      expect(tab2Collected).not.toContain('CODEX_FIRST_CMD');
      expect(tab2Collected).not.toContain('SHARED_SCREEN_SYNC');

      tab2Ws.send(JSON.stringify({ data: 'echo TAB2_ONLY_CMD\r' }));
      await new Promise((r) => setTimeout(r, 80));
      expect(tab2Collected).toContain('TAB2_ONLY_CMD');
      expect(uiCollected).not.toContain('TAB2_ONLY_CMD');

      const mainRead = await fetch(
        `${baseHttp}/api/runtimes/${runtime.id}/terminal/output`,
      );
      const mainReadJson = (await mainRead.json()) as { output: string };
      expect(mainReadJson.output).not.toContain('TAB2_ONLY_CMD');

      tab2Ws.close(4000, 'tab_closed');
      uiWs.close();

      // 3. Background exec channel works without touching shared terminal
      const execRes = await fetch(`${baseHttp}/api/runtimes/${runtime.id}/exec`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'nvidia-smi', cwd: '/content/workspace' }),
      });
      expect(execRes.status).toBe(200);
      const execJson = (await execRes.json()) as { exitCode: number; stdout: string };
      expect(execJson.exitCode).toBe(0);
      expect(execJson.stdout).toContain('NVIDIA L4');

      // 4. Local folder sync upload (with ignores) and download back
      const upRes = await fetch(`${baseHttp}/api/sync/upload-local`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          runtimeId: runtime.id,
          channel: 'runtime_ssd',
          localPath: localProj,
          remotePath: '/content/workspace/myproj',
        }),
      });
      expect(upRes.status).toBe(200);
      const upJson = (await upRes.json()) as { fileCount: number; remotePath: string };
      expect(upJson.fileCount).toBe(2);

      // Confirm ignored files are absent on remote
      const remoteList = await fetch(
        `${baseHttp}/api/drive/files?channel=runtime_ssd&runtimeId=${runtime.id}&path=/content/workspace/myproj`,
      );
      const remoteEntries = ((await remoteList.json()) as { entries: Array<{ name: string }> })
        .entries;
      const names = remoteEntries.map((e) => e.name);
      expect(names).toContain('train.py');
      expect(names).toContain('src');
      expect(names).not.toContain('.git');
      expect(names).not.toContain('node_modules');
      expect(names).not.toContain('__pycache__');
      expect(names).not.toContain('.venv');
      expect(names).not.toContain('extra.pyc');

      // Download remote directory back to a fresh local directory
      const dlRes = await fetch(`${baseHttp}/api/sync/download-local`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          runtimeId: runtime.id,
          channel: 'runtime_ssd',
          remotePath: '/content/workspace/myproj',
          localPath: downloadDir,
        }),
      });
      expect(dlRes.status).toBe(200);
      const dlJson = (await dlRes.json()) as { mode: string; fileCount: number };
      expect(dlJson.mode).toBe('directory');
      expect(dlJson.fileCount).toBe(2);
      expect(fs.readFileSync(path.join(downloadDir, 'train.py'), 'utf8')).toContain(
        'hello colab',
      );
      expect(fs.readFileSync(path.join(downloadDir, 'src', 'model.py'), 'utf8')).toContain(
        'class Net',
      );

      // 5. Training monitor: error pattern wake-up preserves runtime
      const seqBeforeErr = app.terminalBridge.getNextSeq(runtime.id);
      const watchErrPromise = fetch(`${baseHttp}/api/runtimes/${runtime.id}/training/watch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sinceSeq: seqBeforeErr, waitSec: 10 }),
      });

      setTimeout(() => {
        void app.terminalBridge.sendInput(
          runtime.id,
          'echo RuntimeError: CUDA out of memory. Tried to allocate 4.00 GiB\r',
        );
      }, 60);

      const watchErrRes = await watchErrPromise;
      expect(watchErrRes.status).toBe(200);
      const watchErrJson = (await watchErrRes.json()) as {
        status: string;
        matchedPattern: string;
        newOutput: string;
      };
      expect(watchErrJson.status).toBe('error_detected');
      expect(['CUDA out of memory', 'RuntimeError']).toContain(watchErrJson.matchedPattern);
      expect(watchErrJson.newOutput).toContain('CUDA out of memory');
      expect(app.runtimeService.getRuntime(runtime.id)).not.toBeNull();

      // 6. Training monitor: completion pattern wake-up preserves runtime
      const seqBeforeDone = watchErrJson.nextSeq;
      const watchDonePromise = fetch(`${baseHttp}/api/runtimes/${runtime.id}/training/watch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sinceSeq: seqBeforeDone,
          waitSec: 10,
          completionPatterns: ['TRAINING_DONE_OK'],
        }),
      });

      setTimeout(() => {
        void app.terminalBridge.sendInput(runtime.id, 'echo TRAINING_DONE_OK\r');
      }, 60);

      const watchDoneRes = await watchDonePromise;
      const watchDoneJson = (await watchDoneRes.json()) as { status: string };
      expect(watchDoneJson.status).toBe('completed');
      expect(app.runtimeService.getRuntime(runtime.id)).not.toBeNull();

      // Verify codex.activity & training.alert events emitted
      await new Promise((r) => setTimeout(r, 40));
      expect(observedEvents.some((e) => e.type === 'codex.activity')).toBe(true);
      expect(observedEvents.some((e) => e.type === 'training.alert')).toBe(true);
    } finally {
      eventWs.close();
      await app.close();
    }
  });
});

describe('CodexIntegrationService lossless config.toml surgery & skill sync', () => {
  it('preserves existing Codex sections, creates backup, and writes valid MCP + skill files', () => {
    const dataDir = makeTempDir('colabdeck-codex-data-');
    const codexHome = makeTempDir('colabdeck-codex-home-');
    const fakeBinDir = makeTempDir('colabdeck-fake-bin-');

    const fakeExe = path.join(fakeBinDir, 'ColabDeck.exe');
    const fakeBridge = path.join(fakeBinDir, 'mcp-bridge.cjs');
    fs.writeFileSync(fakeExe, 'exe-placeholder', 'utf8');
    fs.writeFileSync(fakeBridge, 'bridge-placeholder', 'utf8');

    const originalToml = [
      'model_provider = "openai"',
      'model = "gpt-5"',
      '',
      '[mcp_servers.open-design]',
      'command = \'C:\\Open Design.exe\'',
      '',
      '[windows]',
      'sandbox = "elevated"',
      '',
      '[projects.\'c:\\projects\\demo-app\']',
      'trust_level = "trusted"',
      '',
    ].join('\n');

    const configPath = path.join(codexHome, 'config.toml');
    fs.writeFileSync(configPath, originalToml, 'utf8');

    const service = new CodexIntegrationService({
      config: {
        host: '127.0.0.1',
        port: 3845,
        dataDir,
        dbPath: path.join(dataDir, 'colab-deck.db'),
        masterKeyPath: path.join(dataDir, 'master.key'),
        initialMockMode: true,
        envColabClientId: '',
        envColabClientSecret: '',
      },
      codexHome,
      defaultExePath: fakeExe,
      defaultBridgePath: fakeBridge,
      defaultNodeCommand: fakeExe,
    });

    const st1 = service.syncConfig();
    expect(st1.configured).toBe(true);
    expect(st1.pathValid).toBe(true);
    expect(st1.skillInstalled).toBe(true);

    // Backup preserved verbatim
    expect(fs.readFileSync(`${configPath}.colabdeck.bak`, 'utf8')).toBe(originalToml);

    const updatedToml = fs.readFileSync(configPath, 'utf8');
    expect(updatedToml).toContain('model = "gpt-5"');
    expect(updatedToml).toContain('[mcp_servers.open-design]');
    expect(updatedToml).toContain('[windows]');
    expect(updatedToml).toContain('[projects.\'c:\\projects\\demo-app\']');
    expect(updatedToml).toContain('[mcp_servers.colab-deck]');
    expect(updatedToml).toContain('[mcp_servers.colab-deck.env]');
    expect(updatedToml).toContain(`command = '${fakeExe}'`);
    expect(updatedToml).toContain(`args = ['${fakeBridge}']`);
    expect(updatedToml).toContain('ELECTRON_RUN_AS_NODE = "1"');

    // Re-syncing updates in place without duplicating headers
    const fakeExe2 = path.join(fakeBinDir, 'ColabDeck2.exe');
    fs.writeFileSync(fakeExe2, 'exe2', 'utf8');
    const st2 = service.syncConfig({ exePath: fakeExe2, nodeCommand: fakeExe2 });
    expect(st2.pathValid).toBe(true);

    const updatedToml2 = fs.readFileSync(configPath, 'utf8');
    expect(updatedToml2.match(/\[mcp_servers\.colab-deck\]/g)?.length).toBe(1);
    expect(updatedToml2.match(/\[mcp_servers\.colab-deck\.env\]/g)?.length).toBe(1);
    expect(updatedToml2).toContain(`command = '${fakeExe2}'`);
    expect(fs.existsSync(path.join(codexHome, 'skills', 'colab-deck', 'SKILL.md'))).toBe(true);
    expect(
      fs.existsSync(path.join(codexHome, 'skills', 'colab-deck', 'agents', 'openai.yaml')),
    ).toBe(true);
  });
});
