import { buildServerApp } from './app.js';
import {
  clearDaemonDiscoveryFile,
  writeDaemonDiscoveryFile,
} from './services/daemon-discovery.js';

async function main() {
  const app = await buildServerApp();

  const address = await app.fastify.listen({
    host: app.config.host,
    port: app.config.port,
  });

  const addrInfo = app.fastify.server.address();
  const actualPort =
    addrInfo && typeof addrInfo === 'object' ? addrInfo.port : app.config.port;

  writeDaemonDiscoveryFile(app.config.dataDir, {
    app: 'colab-deck',
    pid: process.pid,
    host: app.config.host,
    port: actualPort,
    url: `http://${app.config.host}:${actualPort}`,
    exePath: process.execPath,
    startedAt: new Date().toISOString(),
  });

  const modeLabel = app.db.getSettings().mockMode ? 'MOCK DEMO' : 'LIVE COLAB';
  console.log(`[ColabDeck] Listening on ${address} (${modeLabel} mode)`);
  console.log(`[ColabDeck] Data directory: ${app.config.dataDir}`);

  const shutdown = async () => {
    console.log('\n[ColabDeck] Shutting down gracefully...');
    clearDaemonDiscoveryFile(app.config.dataDir, process.pid);
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}

main().catch((err) => {
  console.error('[ColabDeck] Fatal startup error:', err);
  process.exit(1);
});
