import type {
  AcceleratorModel,
  AccountSummary,
  ApiErrorPayload,
  AppSettings,
  CodexIntegrationStatus,
  DriveChannel,
  DriveCredentialSummary,
  DriveEntry,
  DriveMountMethod,
  LedgerSummary,
  RuntimeInstance,
  RuntimeSpecInfo,
  RuntimeVariant,
  TelemetrySnapshot,
  TransferTask,
  UsageSession,
} from '@colab-deck/shared';

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(payload: ApiErrorPayload, status: number) {
    super(payload.error);
    this.code = payload.code;
    this.status = status;
    this.details = payload.details;
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (init?.body && !(init.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text, code: 'INTERNAL_ERROR' };
    }
  }

  if (!res.ok) {
    const errPayload = parsed as Partial<ApiErrorPayload>;
    throw new ApiClientError(
      {
        error: errPayload.error || `HTTP ${res.status}`,
        code: errPayload.code || 'INTERNAL_ERROR',
        details: errPayload.details,
      },
      res.status,
    );
  }

  return parsed as T;
}

export interface FilePreviewResponse {
  path: string;
  mimeType: string;
  size: number;
  truncated: boolean;
  isText: boolean;
  isImage: boolean;
  textContent?: string;
  base64?: string;
}

export const api = {
  pauseProjectRunRelease:(id:string)=>request('/api/runs/'+encodeURIComponent(id)+'/release-policy',{method:'POST',body:JSON.stringify({mode:'manual',authorized:false,graceSeconds:0})}),
  stopProjectRun:(id:string)=>request('/api/runs/'+encodeURIComponent(id)+'/stop',{method:'POST',body:'{}'}),
  readProjectRunLogs:(id:string)=>request<{stdout:string;stderr:string}>('/api/runs/'+encodeURIComponent(id)+'/logs'),
  startProjectRun:(id:string,command:string)=>request('/api/runs/'+encodeURIComponent(id)+'/start',{method:'POST',body:JSON.stringify({command})}),
  persistProjectRun:(id:string)=>request('/api/runs/'+encodeURIComponent(id)+'/persist',{method:'POST',body:JSON.stringify({kind:'final'})}),
  finalizeProjectRun:(id:string)=>request('/api/runs/'+encodeURIComponent(id)+'/finalize',{method:'POST',body:'{}'}),
  listProjects: () => request<{ projects: import('@colab-deck/shared').ProjectRecord[] }>('/api/projects'),
  saveProject: (project: import('@colab-deck/shared').ProjectConfig) => request('/api/projects', {method:'POST',body:JSON.stringify(project)}),
  projectStatus: (id:string) => request<{project:import('@colab-deck/shared').ProjectRecord;jobs:import('@colab-deck/shared').WorkflowJob[];runs:import('@colab-deck/shared').ResearchRun[];syncs:import('@colab-deck/shared').SyncReport[];activities:{id:string;phase:string;estimatedCcu:number}[]}>('/api/projects/'+encodeURIComponent(id)),
  prepareProject: (id:string,input:{runtimeId?:string;allowAllocate?:boolean;runId?:string}) => request('/api/projects/'+encodeURIComponent(id)+'/prepare',{method:'POST',body:JSON.stringify(input)}),
  syncProject: (id:string,runtimeId:string,previewId?:string) => request('/api/projects/'+encodeURIComponent(id)+'/sync',{method:'POST',body:JSON.stringify({runtimeId,previewId})}),
  cancelJob: (id:string) => request('/api/jobs/'+encodeURIComponent(id)+'/cancel',{method:'POST',body:'{}'}),
  health: () => request<{ ok: boolean; mockMode: boolean; timestamp: string }>('/api/health'),

  // Accounts
  listAccounts: () => request<{ accounts: AccountSummary[] }>('/api/accounts'),
  startOAuth: () =>
    request<{ state: string; authUrl: string }>('/api/accounts/oauth/start', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  startSubscriptionOAuth: (accountId: string) =>
    request<{ state: string; authUrl: string }>(
      `/api/accounts/${encodeURIComponent(accountId)}/subscription/oauth/start`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  getOAuthStatus: (state: string, signal?: AbortSignal) =>
    request<{
      state: string;
      status: 'pending' | 'completed' | 'failed';
      authUrl: string;
      account?: AccountSummary;
      error?: string;
    }>(`/api/accounts/oauth/status/${encodeURIComponent(state)}`, { signal }),
  activateAccount: (id: string) =>
    request<{ accounts: AccountSummary[] }>(`/api/accounts/${encodeURIComponent(id)}/activate`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  deleteAccount: (id: string) =>
    request<{ accounts: AccountSummary[] }>(`/api/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  refreshAllCcu: () =>
    request<{ accounts: AccountSummary[] }>('/api/accounts/refresh-ccu', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // Runtimes & Telemetry
  getRuntimeSpecs: (accountId?: string) =>
    request<{ specs: RuntimeSpecInfo[] }>(
      `/api/runtimes/specs${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ''}`,
    ),
  listRuntimes: () => request<{ runtimes: RuntimeInstance[] }>('/api/runtimes'),
  connectRuntime: (payload: {
    accountId?: string;
    label?: string;
    variant: RuntimeVariant;
    accelerator: AcceleratorModel;
    fallbackAccelerators: AcceleratorModel[];
    highMem: boolean;
    retryOnUnavailable?: boolean;
    retryIntervalSec?: number;
    maxRetryAttempts?: number;
  }) =>
    request<{ runtime: RuntimeInstance }>('/api/runtimes/connect', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  disconnectRuntime: (id: string, reason = 'manual_release') =>
    request<{ ok: boolean }>(
      `/api/runtimes/${encodeURIComponent(id)}?reason=${encodeURIComponent(reason)}`,
      { method: 'DELETE' },
    ),
  refreshRuntime: (id: string) =>
    request<{ runtime: RuntimeInstance }>(`/api/runtimes/${encodeURIComponent(id)}/refresh`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  dismissPreempted: (id: string) =>
    request<{ ok: boolean }>(`/api/runtimes/preempted/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getTelemetry: (id: string, fresh = false) =>
    request<{ latest: TelemetrySnapshot | null; history: TelemetrySnapshot[] }>(
      `/api/runtimes/${encodeURIComponent(id)}/telemetry${fresh ? '?fresh=1' : ''}`,
    ),
  killProcess: (runtimeId: string, pid: number, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') =>
    request<{ ok: boolean; telemetry: TelemetrySnapshot }>(
      `/api/runtimes/${encodeURIComponent(runtimeId)}/processes/${pid}/kill`,
      {
        method: 'POST',
        body: JSON.stringify({ signal }),
      },
    ),

  // Drive & Runtime Files
  listDriveCredentials: () =>
    request<{
      driveOAuthConfigured: boolean;
      driveOAuthClientIdMask: string;
      credentials: DriveCredentialSummary[];
    }>('/api/drive/credentials'),
  startDriveOAuth: (payload: {
    accountId?: string | null;
    label?: string;
    isDefault?: boolean;
    clientId?: string;
    clientSecret?: string;
  }) =>
    request<{ state: string; authUrl: string }>('/api/drive/credentials/oauth/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getDriveOAuthStatus: (state: string) =>
    request<{
      state: string;
      status: 'pending' | 'completed' | 'failed';
      authUrl: string;
      credential?: DriveCredentialSummary;
      error?: string;
    }>(`/api/drive/credentials/oauth/status/${encodeURIComponent(state)}`),
  importDriveRclone: (payload: {
    accountId?: string | null;
    label?: string;
    remoteName?: string;
    configText: string;
    isDefault?: boolean;
    clientId?: string;
    clientSecret?: string;
  }) =>
    request<{ credential: DriveCredentialSummary }>('/api/drive/credentials/import-rclone', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateDriveCredential: (
    id: string,
    patch: { label?: string; isDefault?: boolean; accountId?: string | null },
  ) =>
    request<{ credential: DriveCredentialSummary }>(`/api/drive/credentials/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteDriveCredential: (id: string) =>
    request<{ ok: boolean }>(`/api/drive/credentials/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  mountDrive: (runtimeId: string) =>
    request<{
      status: 'mounted' | 'auth_required';
      method?: DriveMountMethod;
      durationMs?: number;
      consentUrl?: string;
      fallbackFromRclone?: boolean;
      fallbackReason?: string;
    }>(`/api/runtimes/${encodeURIComponent(runtimeId)}/drive/mount`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  continueDriveAuth: (runtimeId: string) =>
    request<{ ok: boolean; mounted: boolean }>(
      `/api/runtimes/${encodeURIComponent(runtimeId)}/drive/auth-continue`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  cancelDriveAuth: (runtimeId: string) =>
    request<{ ok: boolean }>(
      `/api/runtimes/${encodeURIComponent(runtimeId)}/drive/auth-cancel`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  listFiles: (params: {
    channel: DriveChannel;
    runtimeId: string;
    path: string;
    query?: string;
    signal?: AbortSignal;
  }) => {
    const qs = new URLSearchParams({
      channel: params.channel,
      runtimeId: params.runtimeId,
      path: params.path,
    });
    if (params.query) qs.set('query', params.query);
    return request<{ entries: DriveEntry[] }>(`/api/drive/files?${qs.toString()}`, {
      cache: 'no-store',
      signal: params.signal,
    });
  },
  previewFile: (params: { channel: DriveChannel; runtimeId: string; path: string }) => {
    const qs = new URLSearchParams({
      channel: params.channel,
      runtimeId: params.runtimeId,
      path: params.path,
    });
    return request<FilePreviewResponse>(`/api/drive/preview?${qs.toString()}`);
  },
  getDownloadUrl: (params: { channel: DriveChannel; runtimeId: string; path: string }) => {
    const qs = new URLSearchParams({
      channel: params.channel,
      runtimeId: params.runtimeId,
      path: params.path,
    });
    return `/api/drive/download?${qs.toString()}`;
  },
  getDownloadDirUrl: (params: { channel: DriveChannel; runtimeId: string; path: string }) => {
    const qs = new URLSearchParams({
      channel: params.channel,
      runtimeId: params.runtimeId,
      path: params.path,
    });
    return `/api/drive/download-dir?${qs.toString()}`;
  },
  uploadFile: async (params: {
    transferId?: string;
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    file: File;
    signal?: AbortSignal;
  }) => {
    const form = new FormData();
    if (params.transferId) form.append('transferId', params.transferId);
    form.append('channel', params.channel);
    form.append('runtimeId', params.runtimeId);
    form.append('dirPath', params.dirPath);
    form.append('totalBytes', String(params.file.size));
    form.append('file', params.file);
    return request<{ ok: boolean; path: string; transferId: string }>('/api/drive/upload', {
      method: 'POST',
      body: form,
      signal: params.signal,
    });
  },
  uploadBundle: async (params: {
    transferId?: string;
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    bundleName: string;
    items: Array<{ file: File; relativePath: string }>;
    signal?: AbortSignal;
  }) => {
    const form = new FormData();
    if (params.transferId) form.append('transferId', params.transferId);
    form.append('channel', params.channel);
    form.append('runtimeId', params.runtimeId);
    form.append('dirPath', params.dirPath);
    form.append('bundleName', params.bundleName);
    form.append('manifest', JSON.stringify(params.items.map((item) => item.relativePath)));
    for (const item of params.items) {
      form.append('files', item.file, item.file.name);
    }
    return request<{
      ok: boolean;
      targetDir: string;
      fileCount: number;
      transferId: string;
      archiveBytes: number;
    }>('/api/drive/upload-bundle', {
      method: 'POST',
      body: form,
      signal: params.signal,
    });
  },
  listTransfers: (runtimeId?: string) =>
    request<{ transfers: TransferTask[] }>(
      `/api/drive/transfers${runtimeId ? `?runtimeId=${encodeURIComponent(runtimeId)}` : ''}`,
    ),
  cancelTransfer: (transferId: string) =>
    request<{ ok: boolean; cancelled: boolean }>(
      `/api/drive/transfers/${encodeURIComponent(transferId)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  renameFile: (params: {
    channel: DriveChannel;
    runtimeId: string;
    path: string;
    newPath: string;
  }) =>
    request<{ ok: boolean }>('/api/drive/rename', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  createDirectory: (params: { channel: DriveChannel; runtimeId: string; path: string }) =>
    request<{ ok: boolean; path: string }>('/api/drive/mkdir', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  deleteFile: (params: { channel: DriveChannel; runtimeId: string; path: string }) =>
    request<{ ok: boolean }>('/api/drive/files', {
      method: 'DELETE',
      body: JSON.stringify(params),
    }),

  // Ledger
  listSessions: (limit = 200) =>
    request<{ sessions: UsageSession[] }>(`/api/ledger/sessions?limit=${limit}`),
  getLedgerSummary: (month?: string) =>
    request<{ summary: LedgerSummary }>(
      `/api/ledger/summary${month ? `?month=${encodeURIComponent(month)}` : ''}`,
    ),

  // Settings
  getSettings: () => request<{ settings: AppSettings }>('/api/settings'),
  updateSettings: (patch: {
    mockMode?: boolean;
    colabOAuthClientId?: string;
    colabOAuthClientSecret?: string;
    driveOAuthClientId?: string;
    driveOAuthClientSecret?: string;
    ccuPollIntervalSec?: number;
    telemetryIntervalSec?: number;
  }) =>
    request<{ settings: AppSettings }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  // Codex Integration
  getCodexStatus: () => request<{ status: CodexIntegrationStatus }>('/api/codex/status'),
  syncCodex: (params: { exePath?: string; bridgePath?: string; nodeCommand?: string } = {}) =>
    request<{ status: CodexIntegrationStatus }>('/api/codex/sync', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
};
