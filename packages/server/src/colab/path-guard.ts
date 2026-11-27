import { ColabApiError } from './errors.js';

export const PROTECTED_DELETE_ROOTS = new Set([
  '/',
  '/content',
  '/content/drive',
  '/content/drive/MyDrive',
  '/content/workspace',
  '/content/drive/MyDrive/ColabDeck',
  '/content/drive/MyDrive/ColabDeck/workspace',
]);

/**
 * Normalize a remote file or directory path and reject empty or traversal paths.
 */
export function assertSafeRemotePath(
  rawPath: string,
  errorMessage = '非法的远端路径',
): string {
  const replaced = rawPath.trim().replace(/\\/g, '/');
  if (!replaced) {
    throw new ColabApiError('VALIDATION_ERROR', errorMessage, 400);
  }

  const rawSegments = replaced.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    throw new ColabApiError('VALIDATION_ERROR', errorMessage, 400);
  }

  const cleanSegments = rawSegments.filter((seg) => seg.length > 0 && seg !== '.');
  return cleanSegments.length === 0 ? '/' : `/${cleanSegments.join('/')}`;
}

/**
 * Normalize a remote file or directory path and reject traversal or protected root paths.
 */
export function assertMutablePath(
  rawPath: string,
  errorMessage = '不允许修改系统根目录或工作区根目录',
): string {
  const normalized = assertSafeRemotePath(rawPath, errorMessage);
  if (PROTECTED_DELETE_ROOTS.has(normalized)) {
    throw new ColabApiError('VALIDATION_ERROR', errorMessage, 400);
  }
  return normalized;
}

/**
 * Normalize a remote file or directory path and reject traversal or protected root paths for deletion.
 */
export function assertDeletablePath(rawPath: string): string {
  return assertMutablePath(rawPath, '不允许删除系统根目录或工作区根目录');
}

/**
 * Validate a single file or directory entry name.
 */
export function assertValidEntryName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\]/.test(trimmed)) {
    throw new ColabApiError('VALIDATION_ERROR', '名称不能为空且不能包含斜杠或 ..', 400);
  }
  return trimmed;
}
