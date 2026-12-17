import crypto from 'node:crypto';
import {
  type AcceleratorModel,
  REFERENCE_CCU_RATES,
  type RuntimeShape,
  type RuntimeSpecInfo,
  type RuntimeVariant,
  type SubscriptionTier,
} from '@colab-deck/shared';
import { ColabApiError, mapGoogleRpcError, parseColabJson } from './errors.js';
import { normalizeAccelerator } from './v1-client.js';

export interface ColabRuntimeRecord {
  id: string;
  name: string;
  endpoint: string;
  variant: RuntimeVariant;
  accelerator: AcceleratorModel;
  shape: RuntimeShape;
  baseUrl: string;
  proxyToken: string;
  tokenExpiresAt: string;
  state?: string;
}

interface TunnelProxyInfo {
  token?: string;
  tokenExpiresInSeconds?: number;
  url?: string;
}

interface TunnelAssignment {
  accelerator?: string;
  endpoint?: string;
  variant?: number;
  machineShape?: number;
  runtimeProxyInfo?: TunnelProxyInfo;
}

const ACCELERATOR_VRAM_GB: Record<AcceleratorModel, number> = {
  A100: 40,
  L4: 24,
  T4: 16,
  V5E1: 16,
  V28: 64,
  CPU: 0,
};

const ACCELERATOR_LABEL: Record<AcceleratorModel, string> = {
  A100: 'NVIDIA A100-SXM4 (40GB)',
  L4: 'NVIDIA L4 (24GB)',
  T4: 'NVIDIA Tesla T4 (16GB)',
  V5E1: 'Google Cloud TPU v5e-1',
  V28: 'Google Cloud TPU v2-8',
  CPU: 'Standard CPU Runtime',
};

function normalizeVariant(raw?: string): RuntimeVariant {
  const upper = (raw || 'GPU').toUpperCase();
  if (upper.includes('TPU')) return 'TPU';
  if (upper.includes('DEFAULT') || upper.includes('CPU')) return 'DEFAULT';
  return 'GPU';
}

function toApiVariant(variant: RuntimeVariant): string {
  switch (variant) {
    case 'GPU':
      return 'VARIANT_GPU';
    case 'TPU':
      return 'VARIANT_TPU';
    default:
      return 'VARIANT_CPU';
  }
}

function normalizeShape(raw?: string): RuntimeShape {
  return raw === 'SHAPE_HIGHMEM' ? 'SHAPE_HIGHMEM' : 'SHAPE_STANDARD';
}

function stripRuntimePrefix(runtimeNameOrId: string): string {
  return runtimeNameOrId
    .replace(/^\/+/, '')
    .replace(/^v1beta\//, '')
    .replace(/^.*runtimes\//, '');
}

function mapRawRuntime(raw: Record<string, unknown>): ColabRuntimeRecord {
  const conn = (raw.connectionInfo ?? {}) as Record<string, unknown>;
  const spec = (raw.runtimeSpec ?? raw) as Record<string, unknown>;
  const name = String(raw.name || '');
  const endpoint = String(
    conn.endpoint || raw.endpoint || (name ? stripRuntimePrefix(name) : ''),
  );
  const id = name ? stripRuntimePrefix(name) : endpoint;
  const accelerator = normalizeAccelerator(
    String(spec.accelerator || raw.accelerator || 'CPU'),
  );
  const variant = normalizeVariant(
    String(spec.variant || raw.variant || (accelerator === 'CPU' ? 'DEFAULT' : 'GPU')),
  );
  const shape = normalizeShape(String(spec.shape || raw.shape || 'SHAPE_STANDARD'));
  const baseUrl = String(conn.url || raw.baseUrl || '');
  const proxyToken = String(conn.token || '');
  const tokenExpiresAt = String(
    conn.expireTime || new Date(Date.now() + 3600_000).toISOString(),
  );

  return {
    id,
    name: name || `runtimes/${id}`,
    endpoint,
    variant,
    accelerator,
    shape,
    baseUrl: baseUrl.replace(/\/$/, ''),
    proxyToken,
    tokenExpiresAt,
    state: raw.state ? String(raw.state) : undefined,
  };
}

export class ColabV2Client {
  private readonly baseUrl: string;

  constructor(baseUrl = 'https://colaboratory.googleapis.com') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  private headers(accessToken: string): Record<string, string> {
    return {
      Authorization: `Bearer ${accessToken}`,
      'X-Colab-Client-Agent': 'vscode',
      'X-Colab-VS-Code-App-Name': 'Visual Studio Code',
      'X-Colab-VS-Code-Extension-Version': '0.9.7',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  private tunnelHeaders(accessToken: string, extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${accessToken}`,
      'X-Colab-Client-Agent': 'colab-cli',
      Accept: 'application/json',
      ...extra,
    };
  }

  private tunnelRecord(raw: TunnelAssignment, fallback: {
    accelerator: AcceleratorModel;
    variant: RuntimeVariant;
    shape: RuntimeShape;
  }): ColabRuntimeRecord {
    const endpoint = String(raw.endpoint || '');
    const proxy = raw.runtimeProxyInfo ?? {};
    if (!endpoint || !proxy.url || !proxy.token) {
      throw mapGoogleRpcError(502, 'Colab tunnel assignment returned incomplete connection information');
    }
    const variant = raw.variant === 2 ? 'TPU' : raw.variant === 1 ? 'GPU' : fallback.variant;
    return {
      id: endpoint,
      name: `tunnel/${endpoint}`,
      endpoint,
      variant,
      accelerator: normalizeAccelerator(raw.accelerator || fallback.accelerator),
      shape: raw.machineShape === 1 ? 'SHAPE_HIGHMEM' : fallback.shape,
      baseUrl: proxy.url.replace(/\/$/, ''),
      proxyToken: proxy.token,
      tokenExpiresAt: new Date(Date.now() + Math.max(60, Number(proxy.tokenExpiresInSeconds) || 3600) * 1000).toISOString(),
    };
  }

  /**
   * The public Runtime API currently rejects user OAuth tokens unless they
   * carry a Cloud SDK quota project. The official Colab CLI's tunnel API uses
   * the same OAuth token and does not require that ADC-only quota project.
   */
  async assignRuntimeViaTunnel(
    accessToken: string,
    params: { variant: RuntimeVariant; accelerator: AcceleratorModel; shape: RuntimeShape },
  ): Promise<ColabRuntimeRecord> {
    const nbh = `${crypto.randomUUID().replace(/-/g, '_')}${'.'.repeat(8)}`;
    const query = new URLSearchParams({
      nbh,
      variant: params.variant,
      accelerator: params.accelerator === 'CPU' ? 'NONE' : params.accelerator,
      authuser: '0',
    });
    if (params.shape === 'SHAPE_HIGHMEM' && !['L4', 'V5E1', 'V28'].includes(params.accelerator)) {
      query.set('shape', 'hm');
    }
    const url = `https://colab.research.google.com/tun/m/assign?${query}`;
    const first = await fetch(url, { headers: this.tunnelHeaders(accessToken) });
    const firstText = await first.text();
    if (!first.ok) throw mapGoogleRpcError(first.status, firstText);
    const firstBody = parseColabJson<Record<string, unknown>>(firstText);
    if (firstBody.endpoint || firstBody.runtimeProxyInfo) {
      return this.tunnelRecord(firstBody as TunnelAssignment, params);
    }

    const token = String(firstBody.token || '');
    if (!token) throw mapGoogleRpcError(502, 'Colab tunnel assignment returned no token');
    const assigned = await fetch(url, {
      method: 'POST',
      headers: this.tunnelHeaders(accessToken, {
        'X-Goog-Colab-Token': token,
        'Content-Type': 'application/json',
      }),
    });
    const assignedText = await assigned.text();
    if (!assigned.ok) throw mapGoogleRpcError(assigned.status, assignedText);
    return this.tunnelRecord(parseColabJson<TunnelAssignment>(assignedText), params);
  }

  async listRuntimesViaTunnel(accessToken: string): Promise<ColabRuntimeRecord[]> {
    const res = await fetch('https://colab.research.google.com/tun/m/assignments?authuser=0', {
      headers: this.tunnelHeaders(accessToken),
    });
    const body = await res.text();
    if (!res.ok) {
      const error = mapGoogleRpcError(res.status, body);
      // A failed collection request says nothing about an individual VM.
      if (error.code === 'RUNTIME_NOT_FOUND') {
        throw new ColabApiError('INTERNAL_ERROR', 'Colab assignment list unavailable', 502, { status: res.status });
      }
      throw error;
    }
    const parsed = parseColabJson<{ assignments?: TunnelAssignment[] }>(body);
    if (!Array.isArray(parsed?.assignments)) {
      throw new ColabApiError('INTERNAL_ERROR', 'Colab returned an invalid assignment list', 502);
    }
    return parsed.assignments.map((raw) => this.tunnelRecord(raw, {
      accelerator: normalizeAccelerator(raw.accelerator),
      variant: raw.variant === 2 ? 'TPU' : raw.variant === 1 ? 'GPU' : 'DEFAULT',
      shape: raw.machineShape === 1 ? 'SHAPE_HIGHMEM' : 'SHAPE_STANDARD',
    }));
  }

  async refreshRuntimeViaTunnel(accessToken: string, runtimeId: string): Promise<ColabRuntimeRecord> {
    const runtimes = await this.listRuntimesViaTunnel(accessToken);
    const runtime = runtimes.find((item) => item.id === runtimeId || item.endpoint === runtimeId);
    if (!runtime) throw mapGoogleRpcError(404, `Runtime ${runtimeId} not found`);
    return runtime;
  }

  async deleteRuntimeViaTunnel(accessToken: string, runtimeNameOrId: string): Promise<void> {
    const url = `https://colab.research.google.com/tun/m/unassign/${encodeURIComponent(stripRuntimePrefix(runtimeNameOrId))}?authuser=0`;
    const tokenRes = await fetch(url, { headers: this.tunnelHeaders(accessToken) });
    const tokenText = await tokenRes.text();
    if (!tokenRes.ok) throw mapGoogleRpcError(tokenRes.status, tokenText);
    const token = String(parseColabJson<{ token?: string }>(tokenText).token || '');
    if (!token) throw mapGoogleRpcError(502, 'Colab tunnel release returned no token');
    const released = await fetch(url, {
      method: 'POST',
      headers: this.tunnelHeaders(accessToken, {
        'X-Goog-Colab-Token': token,
        'Content-Type': 'application/json',
      }),
    });
    if (!released.ok) throw mapGoogleRpcError(released.status, await released.text());
  }

  async listRuntimeSpecs(accessToken: string): Promise<RuntimeSpecInfo[]> {
    const res = await fetch(`${this.baseUrl}/v1beta/runtimespecs`, {
      method: 'GET',
      headers: this.headers(accessToken),
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw mapGoogleRpcError(res.status, bodyText);
    }

    const parsed = parseColabJson<{
      runtimeSpecs?: Array<{
        eligible?: boolean;
        key?: {
          variant?: string;
          accelerator?: string;
          shape?: string;
        };
        variant?: string;
        accelerator?: string;
        shape?: string;
        availableShapes?: string[];
      }>;
    }>(bodyText);

    const grouped = new Map<string, RuntimeSpecInfo>();
    for (const item of parsed.runtimeSpecs ?? []) {
      if (item.eligible === false) continue;
      const rawVariant = item.key?.variant ?? item.variant;
      const rawAccelerator = item.key?.accelerator ?? item.accelerator;
      const rawShape = item.key?.shape ?? item.shape;

      const accelerator = normalizeAccelerator(rawAccelerator);
      const variant = normalizeVariant(rawVariant);
      const key = `${variant}:${accelerator}`;
      const existing = grouped.get(key);
      const shapes = new Set<RuntimeShape>(existing?.availableShapes ?? []);
      if (rawShape) shapes.add(normalizeShape(rawShape));
      for (const s of item.availableShapes ?? []) shapes.add(normalizeShape(s));
      if (shapes.size === 0) shapes.add('SHAPE_STANDARD');

      grouped.set(key, {
        variant,
        accelerator,
        availableShapes: Array.from(shapes),
        estimatedCcuPerHour: REFERENCE_CCU_RATES[accelerator],
        vramGb: ACCELERATOR_VRAM_GB[accelerator],
        label: ACCELERATOR_LABEL[accelerator],
      });
    }

    return Array.from(grouped.values());
  }

  async getSubscription(accessToken: string): Promise<SubscriptionTier> {
    try {
      const res = await fetch(`${this.baseUrl}/v1beta/subscription`, {
        method: 'GET',
        headers: this.headers(accessToken),
      });
      const bodyText = await res.text();
      if (!res.ok) throw mapGoogleRpcError(res.status, bodyText);
      return this.normalizeSubscriptionTier(String((parseColabJson<{ tier?: string }>(bodyText)).tier || ''));
    } catch (restError) {
      // Google also exposes this read-only method through its official MCP
      // endpoint. Some OAuth clients are rejected by the REST gateway's quota
      // project check while the MCP facade still accepts the same token.
      try {
        const res = await fetch(`${this.baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            ...this.headers(accessToken),
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'get_subscription', arguments: {} },
          }),
        });
        const bodyText = await res.text();
        if (!res.ok) throw mapGoogleRpcError(res.status, bodyText);
        const tier = this.findSubscriptionTier(bodyText);
        if (!tier) throw mapGoogleRpcError(502, 'Colab MCP returned no subscription tier');
        return this.normalizeSubscriptionTier(tier);
      } catch {
        throw restError;
      }
    }
  }

  private normalizeSubscriptionTier(tier: string): SubscriptionTier {
    switch (tier) {
      case 'SUBSCRIPTION_TIER_PRO':
      case 'PRO':
        return 'PRO';
      case 'SUBSCRIPTION_TIER_PRO_PLUS':
      case 'PRO_PLUS':
        return 'PRO_PLUS';
      case 'SUBSCRIPTION_TIER_FREE':
      case 'FREE':
        return 'NONE';
      default:
        throw mapGoogleRpcError(502, `Colab returned an unknown subscription tier: ${tier || 'missing'}`);
    }
  }

  private findSubscriptionTier(rawText: string): string | null {
    const candidates = [rawText];
    for (const match of rawText.matchAll(/data:\s*(\{.*?\})(?:\r?\n|$)/gs)) {
      candidates.push(match[1]);
    }
    const visit = (value: unknown): string | null => {
      if (typeof value === 'string' && /^(?:SUBSCRIPTION_TIER_)?(?:FREE|PRO|PRO_PLUS)$/.test(value)) {
        return value;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          const found = visit(item);
          if (found) return found;
        }
      } else if (value && typeof value === 'object') {
        for (const item of Object.values(value)) {
          const found = visit(item);
          if (found) return found;
        }
      }
      return null;
    };
    for (const candidate of candidates) {
      try {
        const found = visit(parseColabJson<unknown>(candidate));
        if (found) return found;
      } catch {
        // Continue through SSE frames or non-JSON keep-alive lines.
      }
    }
    return null;
  }

  async listRuntimes(accessToken: string): Promise<ColabRuntimeRecord[]> {
    const res = await fetch(`${this.baseUrl}/v1beta/runtimes`, {
      method: 'GET',
      headers: this.headers(accessToken),
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw mapGoogleRpcError(res.status, bodyText);
    }
    const parsed = parseColabJson<{ runtimes?: Array<Record<string, unknown>> }>(bodyText);
    return (parsed.runtimes ?? []).map(mapRawRuntime);
  }

  async assignRuntime(
    accessToken: string,
    params: {
      variant: RuntimeVariant;
      accelerator: AcceleratorModel;
      shape: RuntimeShape;
      requestId?: string;
    },
  ): Promise<ColabRuntimeRecord> {
    const requestId = params.requestId || crypto.randomUUID();
    const apiVariant = toApiVariant(params.variant);
    const apiAccelerator = params.accelerator === 'CPU' ? 'NONE' : params.accelerator;

    const res = await fetch(
      `${this.baseUrl}/v1beta/runtimes?requestId=${encodeURIComponent(requestId)}`,
      {
        method: 'POST',
        headers: this.headers(accessToken),
        body: JSON.stringify({
          runtimeSpec: {
            variant: apiVariant,
            accelerator: apiAccelerator,
            shape: params.shape,
          },
        }),
      },
    );

    const bodyText = await res.text();
    if (!res.ok) {
      throw mapGoogleRpcError(res.status, bodyText);
    }

    const opOrRuntime = parseColabJson<Record<string, unknown>>(bodyText);
    if (opOrRuntime.connectionInfo || opOrRuntime.endpoint) {
      return mapRawRuntime(opOrRuntime);
    }

    if (opOrRuntime.done && opOrRuntime.error) {
      throw mapGoogleRpcError(400, JSON.stringify({ error: opOrRuntime.error }));
    }
    if (opOrRuntime.done && opOrRuntime.response && typeof opOrRuntime.response === 'object') {
      return mapRawRuntime(opOrRuntime.response as Record<string, unknown>);
    }

    const opName = String(opOrRuntime.name || '');
    if (!opName) {
      throw mapGoogleRpcError(
        500,
        'Colab runtime allocation returned neither runtime nor operation name',
      );
    }

    // Long-running operation poll via :wait
    let currentOp = opOrRuntime;
    const operationsId = opName
      .replace(/^\/+/, '')
      .replace(/^v1\//, '')
      .replace(/^operations\//, '');

    for (let attempt = 0; attempt < 15 && !currentOp.done; attempt++) {
      const waitRes = await fetch(
        `${this.baseUrl}/v1/operations/${encodeURIComponent(operationsId)}:wait?timeout=200s`,
        {
          method: 'GET',
          headers: this.headers(accessToken),
        },
      );
      const waitText = await waitRes.text();
      if (!waitRes.ok) {
        throw mapGoogleRpcError(waitRes.status, waitText);
      }
      currentOp = parseColabJson<Record<string, unknown>>(waitText);
    }

    if (currentOp.error) {
      throw mapGoogleRpcError(400, JSON.stringify({ error: currentOp.error }));
    }
    if (!currentOp.response || typeof currentOp.response !== 'object') {
      throw mapGoogleRpcError(504, 'Colab runtime operation completed without runtime payload');
    }

    return mapRawRuntime(currentOp.response as Record<string, unknown>);
  }

  async getRuntime(accessToken: string, runtimeNameOrId: string): Promise<ColabRuntimeRecord> {
    const cleanId = stripRuntimePrefix(runtimeNameOrId);
    const res = await fetch(`${this.baseUrl}/v1beta/runtimes/${encodeURIComponent(cleanId)}`, {
      method: 'GET',
      headers: this.headers(accessToken),
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw mapGoogleRpcError(res.status, bodyText);
    }
    return mapRawRuntime(parseColabJson<Record<string, unknown>>(bodyText));
  }

  async deleteRuntime(
    accessToken: string,
    runtimeNameOrId: string,
    proxyContext?: { baseUrl: string; proxyToken: string },
  ): Promise<void> {
    if (proxyContext?.baseUrl && proxyContext.proxyToken) {
      try {
        const sessRes = await fetch(`${proxyContext.baseUrl}/api/sessions`, {
          headers: { 'X-Colab-Runtime-Proxy-Token': proxyContext.proxyToken },
        });
        if (sessRes.ok) {
          const sessions = (await sessRes.json()) as Array<{ id?: string }>;
          for (const s of sessions) {
            if (s.id) {
              await fetch(`${proxyContext.baseUrl}/api/sessions/${encodeURIComponent(s.id)}`, {
                method: 'DELETE',
                headers: { 'X-Colab-Runtime-Proxy-Token': proxyContext.proxyToken },
              }).catch(() => undefined);
            }
          }
        }
      } catch {
        // Best-effort Jupyter session cleanup
      }
    }

    const cleanId = stripRuntimePrefix(runtimeNameOrId);
    const res = await fetch(
      `${this.baseUrl}/v1beta/runtimes/${encodeURIComponent(cleanId)}?allowMissing=true`,
      {
        method: 'DELETE',
        headers: this.headers(accessToken),
      },
    );
    if (!res.ok) {
      const bodyText = await res.text();
      throw mapGoogleRpcError(res.status, bodyText);
    }
  }
}
