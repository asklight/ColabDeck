import type { ColabErrorCode } from '@colab-deck/shared';

export class ColabApiError extends Error {
  readonly code: ColabErrorCode;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ColabErrorCode,
    message: string,
    httpStatus = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ColabApiError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export function stripXssiPrefix(rawText: string): string {
  if (rawText.startsWith(")]}'\n")) {
    return rawText.slice(5);
  }
  if (rawText.startsWith(")]}'\r\n")) {
    return rawText.slice(6);
  }
  if (rawText.startsWith(")]}'")) {
    return rawText.slice(4);
  }
  return rawText;
}

export function parseColabJson<T>(rawText: string): T {
  const cleaned = stripXssiPrefix(rawText).trim();
  return JSON.parse(cleaned) as T;
}

export function mapGoogleRpcError(status: number, bodyText: string): ColabApiError {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = parseColabJson<Record<string, unknown>>(bodyText);
  } catch {
    parsed = null;
  }

  const upperBody = bodyText.toUpperCase();
  const errorObj = (parsed?.error ?? parsed) as
    | { message?: string; status?: string; details?: unknown[] }
    | undefined;
  const message = errorObj?.message || bodyText || `HTTP ${status}`;

  if (upperBody.includes('TOO_MANY_ACTIVE_RUNTIMES')) {
    return new ColabApiError('TOO_MANY_ACTIVE_RUNTIMES', message, 409, { status });
  }
  if (upperBody.includes('QUOTA_EXCEEDED_USAGE_TIME')) {
    return new ColabApiError('QUOTA_EXCEEDED_USAGE_TIME', message, 429, { status });
  }
  if (upperBody.includes('DENYLISTED')) {
    return new ColabApiError('DENYLISTED', message, 403, { status });
  }
  if (
    upperBody.includes('FAILED_PRECONDITION') ||
    upperBody.includes('RESOURCE_EXHAUSTED') ||
    upperBody.includes('UNAVAILABLE') ||
    status === 412
  ) {
    return new ColabApiError('ACCELERATOR_UNAVAILABLE', message, 503, { status });
  }
  if (status === 401 || upperBody.includes('UNAUTHENTICATED')) {
    return new ColabApiError('REAUTH_REQUIRED', message, 401, { status });
  }
  if (status === 404 || upperBody.includes('NOT_FOUND')) {
    return new ColabApiError('RUNTIME_NOT_FOUND', message, 404, { status });
  }

  return new ColabApiError('INTERNAL_ERROR', message, status >= 400 ? status : 500, { status });
}
