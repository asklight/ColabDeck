import {
  type AcceleratorModel,
  type CcuInfo,
  REFERENCE_CCU_RATES,
  type SubscriptionTier,
} from '@colab-deck/shared';
import { ColabApiError, mapGoogleRpcError, parseColabJson } from './errors.js';
import { GoogleHttpClient } from '../services/google-http.js';

export interface RawUserInfoResponse {
  currentBalance: number;
  eligibleGpus?: string[];
  eligibleTpus?: string[];
  subscriptionTier?: string;
  consumptionRateHourly?: number;
  assignmentsCount?: number;
  freeCcuQuotaInfo?: {
    remainingTokens?: number | string;
    nextRefillTimestampSec?: number;
  };
}

export interface CredentialPropagationResult {
  consentRequired: boolean;
  consentUrl?: string;
}

const VALID_ACCELERATORS = new Set<AcceleratorModel>(['T4', 'L4', 'A100', 'V5E1', 'V28', 'CPU']);

function normalizeTier(raw?: string): SubscriptionTier | null {
  switch (raw) {
    case 'PRO':
    case 'SUBSCRIPTION_TIER_PRO':
      return 'PRO';
    case 'PRO_PLUS':
    case 'SUBSCRIPTION_TIER_PRO_PLUS':
      return 'PRO_PLUS';
    case 'PAY_AS_YOU_GO':
    case 'SUBSCRIPTION_TIER_PAY_AS_YOU_GO':
      return 'PAY_AS_YOU_GO';
    case 'NONE':
    case 'SUBSCRIPTION_TIER_NONE':
      return 'NONE';
    default:
      return null;
  }
}

export function normalizeAccelerator(raw?: string): AcceleratorModel {
  const upper = (raw || 'CPU').toUpperCase();
  if (upper.includes('A100')) return 'A100';
  if (upper.includes('L4')) return 'L4';
  if (upper.includes('T4')) return 'T4';
  if (upper.includes('V5E')) return 'V5E1';
  if (upper.includes('V28') || upper.includes('V2')) return 'V28';
  return VALID_ACCELERATORS.has(upper as AcceleratorModel) ? (upper as AcceleratorModel) : 'CPU';
}

export class ColabV1Client {
  private readonly baseUrl: string;
  private readonly sessionBaseUrl: string;

  constructor(
    baseUrl = 'https://colab.pa.googleapis.com',
    sessionBaseUrl = 'https://colab.research.google.com',
    private readonly httpClient = new GoogleHttpClient(),
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.sessionBaseUrl = sessionBaseUrl.replace(/\/$/, '');
  }

  private commonHeaders(accessToken: string): Record<string, string> {
    return {
      Authorization: `Bearer ${accessToken}`,
      'X-Colab-Client-Agent': 'vscode',
      'X-Colab-VS-Code-App-Name': 'Visual Studio Code',
      'X-Colab-VS-Code-Extension-Version': '0.9.7',
      Accept: 'application/json',
    };
  }

  async getUserInfo(accessToken: string, activeAccelerators: AcceleratorModel[] = []): Promise<CcuInfo> {
    const res = await this.httpClient.request(
      `${this.sessionBaseUrl}/tun/m/ccu-info?authuser=0`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'X-Colab-Client-Agent': 'colab-cli',
          Accept: 'application/json',
        },
      },
    );

    const bodyText = res.body;
    if (!res.ok) {
      throw mapGoogleRpcError(res.status, bodyText);
    }

    const raw = parseColabJson<RawUserInfoResponse>(bodyText);
    if (
      typeof raw.currentBalance !== 'number' || !Number.isFinite(raw.currentBalance) ||
      typeof raw.consumptionRateHourly !== 'number' || !Number.isFinite(raw.consumptionRateHourly) ||
      typeof raw.assignmentsCount !== 'number' || !Number.isFinite(raw.assignmentsCount)
    ) {
      throw new ColabApiError('INTERNAL_ERROR', 'Colab returned an invalid CCU response', 502);
    }
    const eligibleSet = new Set<AcceleratorModel>();
    for (const model of [...(raw.eligibleGpus ?? []), ...(raw.eligibleTpus ?? [])]) {
      // Only advertise accelerators this workbench can launch; unknown models are not CPUs.
      if (VALID_ACCELERATORS.has(model as AcceleratorModel)) {
        eligibleSet.add(model as AcceleratorModel);
      }
    }
    eligibleSet.add('CPU');

    const balance = raw.currentBalance;
    const liveRate = raw.consumptionRateHourly;
    let rate = liveRate;
    let rateSource: 'live' | 'estimated' = 'live';

    if (rate <= 0 && activeAccelerators.length > 0) {
      rate = activeAccelerators.reduce((sum, acc) => sum + REFERENCE_CCU_RATES[acc], 0);
      rateSource = 'estimated';
    }

    const estimatedHoursRemaining =
      rate > 0 && balance > 0 ? Number((balance / rate).toFixed(2)) : null;

    const freeCcuQuotaInfo = raw.freeCcuQuotaInfo
      ? {
          remainingTokens:
            raw.freeCcuQuotaInfo.remainingTokens !== undefined
              ? Number(raw.freeCcuQuotaInfo.remainingTokens)
              : undefined,
          nextRefillTimestampSec: raw.freeCcuQuotaInfo.nextRefillTimestampSec,
        }
      : undefined;

    return {
      subscriptionTier: normalizeTier(raw.subscriptionTier),
      paidComputeUnitsBalance: Number(balance.toFixed(2)),
      consumptionRateHourly: Number(rate.toFixed(2)),
      rateSource,
      estimatedHoursRemaining,
      assignmentsCount: Number(raw.assignmentsCount ?? activeAccelerators.length),
      eligibleAccelerators: Array.from(eligibleSet),
      freeCcuQuotaInfo,
      fetchedAt: new Date().toISOString(),
    };
  }

  async enableCredentialPropagation(params: {
    accessToken: string;
    endpoint: string;
    dryRun: boolean;
    authType?: 'dfs_ephemeral' | 'auth_user_ephemeral';
  }): Promise<CredentialPropagationResult> {
    const accessTokenType =
      params.authType === 'auth_user_ephemeral'
        ? 'ACCESS_TOKEN_TYPE_AUTH_USER_EPHEMERAL'
        : 'ACCESS_TOKEN_TYPE_DFS_EPHEMERAL';

    const res = await fetch(`${this.baseUrl}/v1/credential-propagation:enable`, {
      method: 'POST',
      headers: {
        ...this.commonHeaders(params.accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        endpoint: params.endpoint,
        accessTokenType,
        dryRun: params.dryRun,
        version: '2',
      }),
    });

    const bodyText = await res.text();
    if (res.ok) {
      return { consentRequired: false };
    }

    if (res.status === 400) {
      try {
        const parsed = parseColabJson<{
          error?: {
            details?: Array<{
              reason?: string;
              metadata?: Record<string, string>;
            }>;
          };
        }>(bodyText);
        const consentDetail = parsed.error?.details?.find(
          (d) => d.reason === 'OAUTH_CONSENT_REQUIRED',
        );
        if (consentDetail || bodyText.includes('OAUTH_CONSENT_REQUIRED')) {
          const consentUrl =
            consentDetail?.metadata?.unauthorized_redirect_uri ||
            extractConsentUrl(parsed as Record<string, unknown>);
          if (consentUrl) {
            return {
              consentRequired: true,
              consentUrl,
            };
          }
        }
      } catch {
        // Fall through to structured error mapping if body is not valid Colab JSON
      }
    }

    throw mapGoogleRpcError(res.status, bodyText);
  }
}

function extractConsentUrl(obj: Record<string, unknown>): string | null {
  const queue: unknown[] = [obj];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== 'object') continue;
    for (const [k, v] of Object.entries(current as Record<string, unknown>)) {
      if (
        (k === 'unauthorized_redirect_uri' || k === 'unauthorizedRedirectUri' || k === 'authUrl') &&
        typeof v === 'string'
      ) {
        return v;
      }
      if (typeof v === 'object' && v !== null) {
        queue.push(v);
      }
    }
  }
  return null;
}
