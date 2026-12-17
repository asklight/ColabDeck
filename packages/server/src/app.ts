import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApiErrorPayload, RuntimeInstance } from '@colab-deck/shared';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { AccountManager } from './auth/manager.js';
import { DriveCredentialManager } from './auth/drive-credentials.js';
import { refreshGoogleToken, startLoopbackOAuthFlow } from './auth/oauth.js';
import { LiveColabAdapter } from './colab/adapter.js';
import { ColabApiError } from './colab/errors.js';
import { HelperKernelManager } from './colab/helper-kernel.js';
import { MockColabAdapter } from './colab/mock-adapter.js';
import { RuntimeProxyClient } from './colab/runtime-proxy.js';
import { TerminalBridge } from './colab/terminal-bridge.js';
import { ColabV1Client } from './colab/v1-client.js';
import { ColabV2Client } from './colab/v2-client.js';
import { loadConfig, type ServerConfig } from './config.js';
import type { AppContext, DesktopHooks } from './context.js';
import { ColabDeckDb } from './db/sqlite.js';
import { WorkbenchStore } from './db/workbench-store.js';
import { RunLifecycleService } from './services/run-lifecycle.js';
import { RemoteProjectFiles } from './services/remote-project-files.js';
import { ProjectSyncService } from './services/project-sync.js';
import { WorkflowJobs } from './services/workflow-jobs.js';
import { ProjectService } from './services/projects.js';
import { registerProjectRoutes } from './routes/projects.js';
import { ResearchRuns } from './services/research-runs.js';
import { ActivityCosts } from './services/activity-costs.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerAutomationRoutes } from './routes/automation.js';
import { registerDriveRoutes } from './routes/drive.js';
import { registerLedgerRoutes } from './routes/ledger.js';
import { registerRuntimeRoutes } from './routes/runtimes.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { CcuPollerService } from './services/ccu-poller.js';
import { CodexIntegrationService } from './services/codex-integration.js';
import { DriveSyncService } from './services/drive-sync.js';
import { EventBus } from './services/event-bus.js';
import { LedgerService } from './services/ledger.js';
import { LocalFileSyncService } from './services/local-file-sync.js';
import { RuntimeService } from './services/runtimes.js';
import { TelemetryService } from './services/telemetry.js';
import { TrainingMonitorService } from './services/training-monitor.js';
import { GoogleHttpClient } from './services/google-http.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackHostHeader(hostHeader?: string): boolean {
  if (!hostHeader) return true;
  const normalized = hostHeader.trim().toLowerCase();
  if (normalized.startsWith('[')) {
    const endIdx = normalized.indexOf(']');
    if (endIdx === -1) return false;
    return normalized.slice(0, endIdx + 1) === '[::1]';
  }
  const hostOnly = normalized.split(':')[0];
  return LOOPBACK_HOSTS.has(hostOnly);
}

function isLoopbackOriginHeader(originHeader?: string): boolean {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface ServerAppOptions {
  googleFetch?: typeof fetch;
  configOverrides?: Partial<ServerConfig>;
  startBackground?: boolean;
  webDistDir?: string;
  codexHome?: string;
  codexDefaults?: {
    exePath?: string;
    bridgePath?: string;
    nodeCommand?: string;
  };
  desktopHooks?: DesktopHooks;
}

export interface ColabDeckApp extends AppContext {
  fastify: FastifyInstance;
  startBackgroundServices: () => void;
  close: () => Promise<void>;
}

export async function buildServerApp(options: ServerAppOptions = {}): Promise<ColabDeckApp> {
  const config = loadConfig(options.configOverrides);
  const db = new ColabDeckDb(config);
  const eventBus = new EventBus();
  const googleHttp = new GoogleHttpClient(options.googleFetch);

  const accounts = new AccountManager(db, {
    httpClient: googleHttp,
    onAccountsChanged: () => {
      eventBus.emit({ type: 'accounts.updated', accounts: accounts.listAccounts() });
    },
  });

  const driveCredentials = new DriveCredentialManager(db, eventBus, {
    refreshTokensFn: params => refreshGoogleToken(params, googleHttp),
    startOAuthFlowFn: params => startLoopbackOAuthFlow({ ...params, httpClient: googleHttp }),
  });
  const helperKernels = new HelperKernelManager();
  const v1Client = new ColabV1Client(undefined, undefined, googleHttp);
  const v2Client = new ColabV2Client();
  const proxyClient = new RuntimeProxyClient();

  const liveAdapter = new LiveColabAdapter({
    db,
    accounts,
    v1: v1Client,
    v2: v2Client,
    proxy: proxyClient,
    kernels: helperKernels,
    driveCredentials,
  });

  const mockAdapter = new MockColabAdapter({ db, accounts, driveCredentials });
  const getAdapter = () => (db.getSettings().mockMode ? mockAdapter : liveAdapter);

  const ledger = new LedgerService({ db, eventBus });

  let runtimeService!: RuntimeService;
  const ccuPoller = new CcuPollerService({
    db,
    accounts,
    getAdapter,
    eventBus,
    getActiveAccelerators: (accountId) =>
      runtimeService ? runtimeService.getActiveAcceleratorsForAccount(accountId) : [],
  });

  runtimeService = new RuntimeService({
    db,
    accounts,
    getAdapter,
    eventBus,
    ledger,
    ccuPoller,
  });

  liveAdapter.setRuntimeAuthResolver((id) => runtimeService.getRuntimeProxyAuth(id));
  accounts.setOnAccountsChanged(() => {
    const list = accounts.listAccounts();
    eventBus.emit({ type: 'accounts.updated', accounts: list });
    if (list.some((a) => a.status === 'active' && a.ccu === null)) {
      void ccuPoller.refreshAllNow().catch(() => undefined);
    }
  });

  const telemetryService = new TelemetryService({
    db,
    getAdapter,
    runtimeService,
    eventBus,
  });

  const terminalBridge = new TerminalBridge({
    openTerminalUpstream: (runtimeId, handlers, options) =>
      getAdapter().openTerminalUpstream(runtimeId, handlers, options),
    isRuntimeActive: (runtimeId) => runtimeService.getRuntime(runtimeId)?.status === 'connected',
    isWorkspaceReady: (runtimeId) => Boolean(runtimeService.getRuntime(runtimeId)?.workspaceReady),
    refreshRuntimeAuth: async (runtimeId) => {
      await runtimeService.refreshRuntimeConnection(runtimeId);
    },
  });

  const driveSync = new DriveSyncService({
    getAdapter,
    runtimeService,
    eventBus,
    onWorkspaceReady: (runtimeId) => {
      terminalBridge.notifyWorkspaceReady(runtimeId);
      runLifecycle.invalidateDriveFlush(runtimeId);
      projects.resumeAuthorizedWorkspaces(runtimeId);
    },
  });

  const trainingMonitor = new TrainingMonitorService({
    terminalBridge,
    runtimeService,
    telemetryService,
    eventBus,
    accounts,
  });

  const localFileSync = new LocalFileSyncService({
    getAdapter,
    driveSync,
  });
  const workbenchStore = new WorkbenchStore(db);
  const runLifecycle = new RunLifecycleService(workbenchStore, runtimeService, driveSync);
  const remoteProjectFiles = new RemoteProjectFiles(getAdapter, driveSync);
  const projectSync = new ProjectSyncService(workbenchStore, remoteProjectFiles);
  const workflowJobs = new WorkflowJobs(workbenchStore,job=>{
    if(job.status==='failed'&&job.runtimeId)eventBus.emit({type:'training.alert',runtimeId:job.runtimeId,level:'error',title:'项目任务阻塞',message:job.error??'Workspace operation failed'});
    if(job.kind==='prepare'&&job.runtimeId&&['failed','cancelled','interrupted'].includes(job.status)) {
      runtimeService.setDriveMounted(job.runtimeId,Boolean(runtimeService.getRuntime(job.runtimeId)?.driveMounted),false);
      runtimeService.setWorkspacePhase(job.runtimeId,job.status==='cancelled'?'cancelled':'failed',job.error);
    }
  },runtimeId=>{
    if(runtimeService.getRuntime(runtimeId)?.status!=='connected')throw new ColabApiError('VALIDATION_ERROR','Runtime is unavailable or releasing',409);
  });
  const projects = new ProjectService(workbenchStore, accounts, runtimeService, driveSync, projectSync, workflowJobs, runLifecycle);
  const researchRuns = new ResearchRuns(runLifecycle,projects,runtimeService,getAdapter);
  const activityCosts = new ActivityCosts(workbenchStore,runtimeService,workflowJobs,runLifecycle);
  let costTimer:NodeJS.Timeout|undefined;

  const codexIntegration = new CodexIntegrationService({
    config,
    eventBus,
    codexHome: options.codexHome,
    defaultExePath: options.codexDefaults?.exePath,
    defaultBridgePath: options.codexDefaults?.bridgePath,
    defaultNodeCommand: options.codexDefaults?.nodeCommand,
  });

  const triggerRuntimeReady = (rt: RuntimeInstance) => {
    if (!runtimeService.isBackgroundEnabled()) return;
    void telemetryService.fetchNow(rt.id, 'baseline').catch(() => undefined);
    void driveSync.autoMountWorkspace(rt.id);
  };

  runtimeService.setLifecycleHooks({
    assertReleaseReady: (runtimeId) => driveSync.assertReleaseReady(runtimeId),
    onBeforeDisconnect: async (runtimeId) => {
      await driveSync.clearRuntime(runtimeId);
      telemetryService.clearRuntime(runtimeId);
      terminalBridge.closeRuntimeTerminals(runtimeId);
    },
    onTokenRefreshed: async (runtimeId) => {
      await terminalBridge.reconnectRuntime(runtimeId);
    },
    onRuntimeReady: triggerRuntimeReady,
  });

  const fastify = Fastify({ logger: false });

  await fastify.register(fastifyWebsocket);
  await fastify.register(fastifyMultipart, {
    limits: {
      fileSize: 4 * 1024 * 1024 * 1024,
      files: 10000,
      fieldSize: 16 * 1024 * 1024,
    },
  });

  // Strict loopback Host & Origin CSRF protection
  fastify.addHook('onRequest', async (req, reply) => {
    if (!isLoopbackHostHeader(req.headers.host)) {
      return reply.code(403).send({
        error: 'Forbidden non-loopback Host header',
        code: 'VALIDATION_ERROR',
      } satisfies ApiErrorPayload);
    }

    const isMutating =
      req.method === 'POST' ||
      req.method === 'PUT' ||
      req.method === 'PATCH' ||
      req.method === 'DELETE';
    const isWsUpgrade = req.headers.upgrade?.toLowerCase() === 'websocket';

    if ((isMutating || isWsUpgrade) && !isLoopbackOriginHeader(req.headers.origin)) {
      return reply.code(403).send({
        error: 'Forbidden cross-origin request to local ColabDeck daemon',
        code: 'VALIDATION_ERROR',
      } satisfies ApiErrorPayload);
    }

    const mcpTool = req.headers['x-colabdeck-mcp-tool'];
    if (typeof mcpTool === 'string' && mcpTool.trim()) {
      codexIntegration.recordMcpActivity(mcpTool.trim());
    }
  });

  fastify.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
        code: 'VALIDATION_ERROR',
        details: { issues: err.issues },
      } satisfies ApiErrorPayload);
    }
    if (err instanceof ColabApiError) {
      return reply.code(err.httpStatus).send({
        error: err.message,
        code: err.code,
        details: err.details,
      } satisfies ApiErrorPayload);
    }
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : String(err);
    return reply.code(statusCode).send({
      error: message,
      code: 'INTERNAL_ERROR',
    } satisfies ApiErrorPayload);
  });

  const ctx: AppContext = {
    config,
    db,
    eventBus,
    accounts,
    driveCredentials,
    helperKernels,
    liveAdapter,
    mockAdapter,
    getAdapter,
    ccuPoller,
    ledger,
    runtimeService,
    telemetryService,
    driveSync,
    terminalBridge,
    trainingMonitor,
    localFileSync,
    workbenchStore,
    runLifecycle,
    projects,
    workflowJobs,
    researchRuns,
    activityCosts,
    codexIntegration,
    desktopHooks: options.desktopHooks,
  };

  fastify.get('/api/health', async () => {
    return {
      ok: true,
      app: 'colab-deck',
      version: '1.2.0',
      workspaceSchemaVersion: 1,
      pid: process.pid,
      mockMode: db.getSettings().mockMode,
      timestamp: new Date().toISOString(),
    };
  });

  registerAuthRoutes(fastify, ctx);
  registerProjectRoutes(fastify, ctx);
  registerRuntimeRoutes(fastify, ctx);
  registerDriveRoutes(fastify, ctx);
  registerLedgerRoutes(fastify, ctx);
  registerSettingsRoutes(fastify, ctx);
  registerAutomationRoutes(fastify, ctx);

  fastify.get('/ws/events', { websocket: true }, (socket) => {
    const sendJson = (payload: unknown) => {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify(payload));
      }
    };

    sendJson({ type: 'accounts.updated', accounts: accounts.listAccounts() });
    sendJson({ type: 'drive.credentials_updated', credentials: driveCredentials.listCredentials() });
    sendJson({ type: 'runtimes.updated', runtimes: runtimeService.getAllRuntimes() });
    sendJson({ type: 'ledger.updated', summary: ledger.getSummary() });
    for (const task of driveSync.listTransfers()) {
      sendJson({ type: 'transfer.updated', task });
    }
    for(const pending of driveSync.listPendingAuthorizations())sendJson({type:'drive.auth_required',...pending});
    for (const notice of runtimeService.getRecentPreempted()) {
      sendJson({ type: 'runtime.preempted', notice });
    }

    const unsubscribe = eventBus.subscribe((event) => {
      sendJson(event);
    });

    socket.on('close', () => {
      unsubscribe();
    });
  });

  fastify.get<{ Params: { runtimeId: string }; Querystring: { sessionId?: string } }>(
    '/ws/terminal/:runtimeId',
    { websocket: true },
    (socket, req) => {
      const query = (req.query ?? {}) as { sessionId?: string };
      void terminalBridge.attachClient(req.params.runtimeId, socket, {
        sessionId: typeof query.sessionId === 'string' ? query.sessionId : undefined,
      });
    },
  );

  let defaultWebDistDir = '';
  try {
    if (import.meta.url) {
      defaultWebDistDir = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        'web',
        'dist',
      );
    }
  } catch {
    defaultWebDistDir = '';
  }
  const webDistDir = options.webDistDir ?? defaultWebDistDir;
  const indexHtmlPath = webDistDir ? path.join(webDistDir, 'index.html') : '';
  if (indexHtmlPath && fs.existsSync(indexHtmlPath)) {
    await fastify.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      wildcard: false,
    });

    fastify.setNotFoundHandler(async (req, reply) => {
      if (
        req.method === 'GET' &&
        !req.url.startsWith('/api/') &&
        !req.url.startsWith('/ws/')
      ) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({
        error: `Route ${req.method} ${req.url} not found`,
        code: 'VALIDATION_ERROR',
      } satisfies ApiErrorPayload);
    });
  }

  const startBackgroundServices = () => {
    costTimer ??= setInterval(()=>{activityCosts.sample();void driveSync.retryPendingAuthorizations();},15000);
    researchRuns.startPolling();
    runtimeService.setBackgroundEnabled(true);
    ccuPoller.start();
    telemetryService.start();
    for (const rt of runtimeService.getAllRuntimes()) {
      if (rt.status === 'connected') {
        triggerRuntimeReady(rt);
      }
    }
    if (accounts.listAccounts().some((a) => a.status === 'active' && a.ccu === null)) {
      void ccuPoller.refreshAllNow().catch(() => undefined);
    }
  };

  if (options.startBackground !== false) {
    startBackgroundServices();
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await researchRuns.stop();
    if(costTimer)clearInterval(costTimer);
    await driveSync.stop();
    await workflowJobs.stop();
    accounts.close();
    driveCredentials.close();
    telemetryService.stop();
    ccuPoller.stop();
    runtimeService.stop();
    terminalBridge.closeAll();
    await helperKernels.closeAll();
    await mockAdapter.stop();
    await fastify.close();
    db.close();
  };

  return {
    ...ctx,
    fastify,
    startBackgroundServices,
    close,
  };
}
