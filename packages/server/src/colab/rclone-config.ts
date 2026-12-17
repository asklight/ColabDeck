import { ColabApiError } from './errors.js';

export const DRIVE_OAUTH_SCOPES = [
  'profile',
  'email',
  'https://www.googleapis.com/auth/drive',
];

export const RCLONE_REMOTE_NAME = 'colabdeck_drive';
export const RCLONE_REMOTE_CONFIG_PATH = '/dev/shm/.colabdeck_rclone.conf';
export const RCLONE_FALLBACK_CONFIG_PATH = '/tmp/.colabdeck_rclone.conf';
export const RCLONE_MOUNT_POINT = '/content/drive/MyDrive';

const ALLOWED_RCLONE_DRIVE_KEYS = new Set([
  'type',
  'scope',
  'client_id',
  'client_secret',
  'token',
  'root_folder_id',
  'team_drive',
  'service_account_credentials',
  'shared_with_me',
  'trashed_only',
  'acknowledge_abuse',
  'stop_on_upload_limit',
  'stop_on_download_limit',
  'chunk_size',
  'upload_cutoff',
]);

export interface ParsedRcloneDriveConfig {
  remoteName: string;
  rcloneSectionIni: string;
  hasCustomClient: boolean;
  clientId?: string;
  clientSecret?: string;
  tokenJson?: string;
  rootFolderId?: string;
  teamDrive?: string;
}

function serializeRcloneSection(fields: Record<string, string | undefined>): string {
  if (Object.values(fields).some(value => value && /[\r\n\0]/.test(value))) {
    throw new ColabApiError('VALIDATION_ERROR', 'Drive 配置字段不能包含换行符或空字符', 400);
  }
  const lines = [`[${RCLONE_REMOTE_NAME}]`];
  const preferredOrder = [
    'type',
    'scope',
    'client_id',
    'client_secret',
    'token',
    'service_account_credentials',
    'root_folder_id',
    'team_drive',
  ];
  const emitted = new Set<string>();
  for (const key of preferredOrder) {
    const val = fields[key];
    if (val !== undefined && val !== '') {
      lines.push(`${key} = ${val}`);
      emitted.add(key);
    }
  }
  for (const [key, val] of Object.entries(fields)) {
    if (!emitted.has(key) && val !== undefined && val !== '') {
      lines.push(`${key} = ${val}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function buildRcloneIniFromOAuth(params: {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  expiryDate: number;
  tokenType?: string;
  rootFolderId?: string;
  teamDrive?: string;
}): { rcloneSectionIni: string; tokenJson: string } {
  const expiryIso = new Date(
    Number.isFinite(params.expiryDate) && params.expiryDate > 0
      ? params.expiryDate
      : Date.now() + 3600_000,
  ).toISOString();

  const tokenObj = {
    access_token: params.accessToken,
    token_type: params.tokenType || 'Bearer',
    refresh_token: params.refreshToken,
    expiry: expiryIso,
  };
  const tokenJson = JSON.stringify(tokenObj);

  const rcloneSectionIni = serializeRcloneSection({
    type: 'drive',
    scope: 'drive',
    client_id: params.clientId.trim(),
    client_secret: params.clientSecret.trim(),
    token: tokenJson,
    root_folder_id: params.rootFolderId,
    team_drive: params.teamDrive,
  });

  return { rcloneSectionIni, tokenJson };
}

function validateTokenObject(rawObj: unknown): {
  tokenJson: string;
  hasRefreshToken: boolean;
} {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new ColabApiError('VALIDATION_ERROR', '无效的 rclone token JSON 格式', 400);
  }
  const obj = rawObj as Record<string, unknown>;
  const refreshToken = typeof obj.refresh_token === 'string' ? obj.refresh_token.trim() : '';
  const accessToken = typeof obj.access_token === 'string' ? obj.access_token.trim() : '';

  if (!refreshToken && !accessToken) {
    throw new ColabApiError(
      'VALIDATION_ERROR',
      'rclone token 缺少 refresh_token 与 access_token，请确认粘贴内容完整',
      400,
    );
  }
  if (!refreshToken) {
    throw new ColabApiError(
      'VALIDATION_ERROR',
      'rclone token 缺少 refresh_token（无法长期自动续期），请重新执行 rclone authorize "drive" 后完整粘贴',
      400,
    );
  }

  return {
    tokenJson: JSON.stringify(obj),
    hasRefreshToken: true,
  };
}

function extractTokenPayloadCandidate(rawText: string): string | null {
  const trimmed = rawText.trim();
  const arrowMatch = trimmed.match(/--->\s*([\s\S]*?)\s*<---/);
  if (arrowMatch?.[1]) {
    return arrowMatch[1].trim();
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return trimmed;
  }
  return null;
}

interface ParsedIniSection {
  name: string;
  fields: Record<string, string>;
}

function parseIniSections(content: string): ParsedIniSection[] {
  const sections: ParsedIniSection[] = [];
  let current: ParsedIniSection | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }
    const headerMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (headerMatch) {
      current = {
        name: headerMatch[1].trim(),
        fields: {},
      };
      sections.push(current);
      continue;
    }
    if (!current) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim().toLowerCase();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key) {
      current.fields[key] = value;
    }
  }

  return sections;
}

export function parseRcloneDriveInput(params: {
  configText: string;
  remoteName?: string;
  clientId?: string;
  clientSecret?: string;
}): ParsedRcloneDriveConfig {
  const rawText = params.configText.trim();
  if (!rawText) {
    throw new ColabApiError('VALIDATION_ERROR', '请粘贴 rclone.conf 内容或 rclone authorize 输出的 Token', 400);
  }

  const overrideClientId = params.clientId?.trim() || undefined;
  const overrideClientSecret = params.clientSecret?.trim() || undefined;
  if (Boolean(overrideClientId) !== Boolean(overrideClientSecret)) {
    throw new ColabApiError(
      'VALIDATION_ERROR',
      '自定义 Client ID 与 Client Secret 必须成对填写或同时留空',
      400,
    );
  }

  const tokenCandidate = extractTokenPayloadCandidate(rawText);
  if (tokenCandidate) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(tokenCandidate);
    } catch {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        '无法解析粘贴的 rclone token JSON，请确认复制内容未被截断',
        400,
      );
    }

    const { tokenJson } = validateTokenObject(parsedJson);
    const remoteName = params.remoteName?.trim() || RCLONE_REMOTE_NAME;
    const rcloneSectionIni = serializeRcloneSection({
      type: 'drive',
      scope: 'drive',
      client_id: overrideClientId,
      client_secret: overrideClientSecret,
      token: tokenJson,
    });

    return {
      remoteName,
      rcloneSectionIni,
      hasCustomClient: Boolean(overrideClientId && overrideClientSecret),
      clientId: overrideClientId,
      clientSecret: overrideClientSecret,
      tokenJson,
    };
  }

  const sections = parseIniSections(rawText);
  if (sections.length === 0) {
    throw new ColabApiError(
      'VALIDATION_ERROR',
      '无法识别导入格式：请粘贴完整 rclone.conf（含 [remote] 区块）或 rclone authorize "drive" 输出的 JSON Token',
      400,
    );
  }

  const requestedRemote = params.remoteName?.trim();
  let selected: ParsedIniSection | undefined;
  if (requestedRemote) {
    selected = sections.find((s) => s.name === requestedRemote);
    if (!selected) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        `在 rclone.conf 中未找到名为 "${requestedRemote}" 的配置区块`,
        400,
      );
    }
    const sectionType = (selected.fields.type || 'drive').toLowerCase();
    if (sectionType !== 'drive') {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        `配置区块 "${requestedRemote}" 的 type 为 "${selected.fields.type}"，仅支持 Google Drive (type = drive)`,
        400,
      );
    }
  } else {
    selected = sections.find((s) => (s.fields.type || '').toLowerCase() === 'drive');
    if (!selected) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        'rclone.conf 中未找到 type = drive 的 Google Drive 配置区块',
        400,
      );
    }
  }

  const rawToken = selected.fields.token;
  const rawSaCreds = selected.fields.service_account_credentials;
  if (!rawToken && !rawSaCreds) {
    throw new ColabApiError(
      'VALIDATION_ERROR',
      `配置区块 [${selected.name}] 缺少 token 或 service_account_credentials 字段`,
      400,
    );
  }

  let validatedTokenJson: string | undefined;
  if (rawToken) {
    let parsedToken: unknown;
    try {
      parsedToken = JSON.parse(rawToken);
    } catch {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        `配置区块 [${selected.name}] 中的 token 不是合法 JSON`,
        400,
      );
    }
    validatedTokenJson = validateTokenObject(parsedToken).tokenJson;
  }

  if (rawSaCreds) {
    try {
      const saParsed = JSON.parse(rawSaCreds) as unknown;
      if (!saParsed || typeof saParsed !== 'object' || Array.isArray(saParsed)) {
        throw new Error('not object');
      }
    } catch {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        `配置区块 [${selected.name}] 中的 service_account_credentials 不是合法 JSON`,
        400,
      );
    }
  }

  const filteredFields: Record<string, string | undefined> = {
    type: 'drive',
    scope: selected.fields.scope || 'drive',
  };
  for (const [k, v] of Object.entries(selected.fields)) {
    if (ALLOWED_RCLONE_DRIVE_KEYS.has(k) && k !== 'type') {
      filteredFields[k] = v;
    }
  }
  if (validatedTokenJson) {
    filteredFields.token = validatedTokenJson;
  }
  if (overrideClientId && overrideClientSecret) {
    filteredFields.client_id = overrideClientId;
    filteredFields.client_secret = overrideClientSecret;
  }

  const finalClientId = filteredFields.client_id?.trim() || undefined;
  const finalClientSecret = filteredFields.client_secret?.trim() || undefined;

  return {
    remoteName: selected.name || RCLONE_REMOTE_NAME,
    rcloneSectionIni: serializeRcloneSection(filteredFields),
    hasCustomClient: Boolean(finalClientId && finalClientSecret),
    clientId: finalClientId,
    clientSecret: finalClientSecret,
    tokenJson: validatedTokenJson,
    rootFolderId: filteredFields.root_folder_id,
    teamDrive: filteredFields.team_drive,
  };
}
