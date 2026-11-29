import crypto from 'node:crypto';
import http from 'node:http';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import type { StoredOAuthTokens } from '../db/sqlite.js';
import { GoogleHttpClient } from '../services/google-http.js';

function createOAuthClient(
  clientId: string,
  clientSecret: string,
  httpClient: GoogleHttpClient,
  redirectUri?: string,
  signal?: AbortSignal,
): OAuth2Client {
  const client = new OAuth2Client(clientId, clientSecret, redirectUri);
  client.transporter = {
    async request<T>(options: Parameters<OAuth2Client['transporter']['request']>[0]) {
      const body = String(options.data ?? '');
      const result = await httpClient.request(String(options.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal,
      }, new URLSearchParams(body).get('grant_type') === 'refresh_token');
      const data = JSON.parse(result.body) as T & { error?: string };
      if (!result.ok) {
        const oauthError = typeof data.error === 'string' ? data.error : `HTTP ${result.status}`;
        throw Object.assign(new Error(`Google OAuth: ${oauthError}`), {
          response: { status: result.status, data: { error: oauthError } },
        });
      }
      return {
        data,
        status: result.status,
        statusText: result.statusText,
        headers: Object.fromEntries(result.headers),
        config: options,
        request: { responseURL: String(options.url) },
      };
    },
  };
  return client;
}

export const COLAB_BASE_SCOPES = [
  'profile',
  'email',
  'https://www.googleapis.com/auth/colaboratory',
];

export interface OAuthUserProfile {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

export interface OAuthFlowHandle {
  state: string;
  authUrl: string;
  redirectUri: string;
  waitForCompletion: Promise<{
    profile: OAuthUserProfile;
    tokens: StoredOAuthTokens;
    scopes: string[];
  }>;
  cancel: () => void;
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function isInvalidGrantError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as {
    message?: string;
    response?: { data?: { error?: string; error_description?: string } };
  };
  const dataErr = anyErr.response?.data?.error;
  if (dataErr === 'invalid_grant') return true;
  return Boolean(anyErr.message && anyErr.message.toLowerCase().includes('invalid_grant'));
}

export async function refreshGoogleToken(params: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}, httpClient = new GoogleHttpClient()): Promise<StoredOAuthTokens> {
  const client = createOAuthClient(params.clientId, params.clientSecret, httpClient);
  client.setCredentials({ refresh_token: params.refreshToken });
  const response = await client.refreshAccessToken();
  const creds = response.credentials;
  if (!creds.access_token) {
    throw new Error('Google OAuth refresh returned no access_token');
  }
  return {
    accessToken: creds.access_token,
    refreshToken: creds.refresh_token || params.refreshToken,
    expiryDate: creds.expiry_date || Date.now() + 3600_000,
    tokenType: creds.token_type ?? 'Bearer',
    idToken: creds.id_token ?? undefined,
  };
}

export async function fetchGoogleUserProfile(
  accessToken: string,
  httpClient = new GoogleHttpClient(),
  signal?: AbortSignal,
): Promise<OAuthUserProfile> {
  const res = await httpClient.request('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Google userinfo: HTTP ${res.status}`);
  }
  const json = JSON.parse(res.body) as {
    id?: string;
    email?: string;
    name?: string;
    picture?: string;
  };
  if (!json.email) {
    throw new Error('Google userinfo response missing email');
  }
  return {
    id: json.id || `google-${crypto.createHash('sha1').update(json.email).digest('hex').slice(0, 12)}`,
    email: json.email,
    name: json.name || json.email.split('@')[0],
    avatarUrl: json.picture ?? null,
  };
}

export async function startLoopbackOAuthFlow(params: {
  clientId: string;
  clientSecret: string;
  scopes: string[];
  timeoutMs?: number;
  httpClient?: GoogleHttpClient;
}): Promise<OAuthFlowHandle> {
  const state = crypto.randomBytes(16).toString('hex');
  const { codeVerifier, codeChallenge } = createPkcePair();
  const timeoutMs = params.timeoutMs ?? 5 * 60_000;
  const httpClient = params.httpClient ?? new GoogleHttpClient();
  const controller = new AbortController();

  let resolveFlow!: (value: {
    profile: OAuthUserProfile;
    tokens: StoredOAuthTokens;
    scopes: string[];
  }) => void;
  let rejectFlow!: (err: Error) => void;

  const waitForCompletion = new Promise<{
    profile: OAuthUserProfile;
    tokens: StoredOAuthTokens;
    scopes: string[];
  }>((resolve, reject) => {
    resolveFlow = resolve;
    rejectFlow = reject;
  });

  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral loopback OAuth callback port');
  }

  const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
  const client = createOAuthClient(params.clientId, params.clientSecret, httpClient, redirectUri, controller.signal);

  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent select_account',
    scope: params.scopes,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: CodeChallengeMethod.S256,
  });

  let closed = false;
  let processing = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    controller.abort();
    clearTimeout(timer);
    server.close();
  };

  const timer = setTimeout(() => {
    cleanup();
    rejectFlow(new Error('OAuth login timed out before callback was received'));
  }, timeoutMs);

  server.on('request', async (req, res) => {
    try {
      const url = new URL(req.url || '/', redirectUri);
      if (url.pathname !== '/callback' && url.pathname !== '/') {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }

      const returnedState = url.searchParams.get('state');
      const errorParam = url.searchParams.get('error');
      const code = url.searchParams.get('code');

      if (returnedState !== state) {
        res.statusCode = 400;
        res.end('Invalid OAuth state');
        return;
      }

      if (closed || processing) {
        res.statusCode = 409;
        res.end('Authorization is already being processed. Return to ColabDeck.');
        return;
      }

      if (errorParam || !code) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          `<html><body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;padding:40px">
          <h2>ColabDeck Authorization Cancelled</h2>
          <p>Authorization was cancelled or no authorization code was supplied.</p>
          <p>You may close this browser tab.</p></body></html>`,
        );
        cleanup();
        rejectFlow(new Error(`Google OAuth rejected: ${errorParam || 'missing code'}`));
        return;
      }

      processing = true;
      const tokenRes = await client.getToken({ code, codeVerifier });
      const creds = tokenRes.tokens;
      if (!creds.access_token) {
        throw new Error('Token exchange succeeded without access_token');
      }

      const profile = await fetchGoogleUserProfile(creds.access_token, httpClient, controller.signal);
      if (closed) throw new Error('OAuth login expired or was cancelled');
      const grantedScopes = creds.scope ? creds.scope.split(' ') : params.scopes;

      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        `<html><body style="font-family:sans-serif;background:#090d16;color:#f8fafc;padding:40px;text-align:center">
        <h2 style="color:#34d399">ColabDeck Connected Successfully</h2>
        <p>Your Google account is connected.</p>
        <p style="color:#94a3b8">You can close this tab and return to ColabDeck.</p>
        <script>setTimeout(() => window.close(), 1500);</script></body></html>`,
      );

      cleanup();
      resolveFlow({
        profile,
        scopes: grantedScopes,
        tokens: {
          accessToken: creds.access_token,
          refreshToken: creds.refresh_token || '',
          expiryDate: creds.expiry_date || Date.now() + 3600_000,
          tokenType: creds.token_type ?? 'Bearer',
          idToken: creds.id_token ?? undefined,
        },
      });
    } catch (err) {
      res.statusCode = 500;
      res.end('Authentication error. Check ColabDeck logs.');
      cleanup();
      rejectFlow(err instanceof Error ? err : new Error(String(err)));
    }
  });

  return {
    state,
    authUrl,
    redirectUri,
    waitForCompletion,
    cancel: () => {
      cleanup();
      rejectFlow(new Error('OAuth login cancelled by user'));
    },
  };
}
