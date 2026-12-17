import type { DriveEntry } from '@colab-deck/shared';
import { parseColabJson } from './errors.js';

export const DEFAULT_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;

export interface WriteFileStreamOptions {
  totalBytes?: number;
  chunkBytes?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  onProgress?: (info: {
    bytesTransferred: number;
    chunksCompleted: number;
    chunksTotal: number;
  }) => void;
  stagingFallback?: {
    getTempPath: () => string;
    finalize: (tempPath: string, targetPath: string) => Promise<void>;
    cleanup: (tempPath: string) => Promise<void>;
  };
}

function makeAbortError(): Error {
  const err = new Error('Transfer aborted');
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

function encodeContentsPath(rawPath: string): string {
  return rawPath
    .replace(/^\/+/, '')
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * Error thrown by Jupyter Contents API requests so callers can inspect the HTTP status.
 */
export class ContentsHttpError extends Error {
  readonly status: number;
  readonly responseText: string;

  constructor(prefix: string, status: number, responseText: string) {
    const detail = responseText.slice(0, 300).trim();
    super(detail ? `${prefix} HTTP ${status}: ${detail}` : `${prefix} HTTP ${status}`);
    this.name = 'ContentsHttpError';
    this.status = status;
    this.responseText = responseText;
  }
}

/**
 * Error thrown by Jupyter Contents DELETE requests so callers can inspect the HTTP status.
 */
export class ContentsDeleteError extends ContentsHttpError {
  constructor(status: number, responseText: string) {
    super('Contents delete', status, responseText);
    this.name = 'ContentsDeleteError';
  }
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw makeAbortError();
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface RuntimeResourcesPayload {
  ramUsedMb: number;
  ramTotalMb: number;
  diskUsedGb: number;
  diskTotalGb: number;
  gpuName?: string;
  gpuUtilizationPct?: number;
  gpuMemoryUsedMb?: number;
  gpuMemoryTotalMb?: number;
}

export class RuntimeProxyClient {
  private headers(proxyToken: string, extra?: Record<string, string>): Record<string, string> {
    return {
      'X-Colab-Runtime-Proxy-Token': proxyToken,
      'X-Colab-Client-Agent': 'vscode',
      ...extra,
    };
  }

  async getResources(baseUrl: string, proxyToken: string): Promise<RuntimeResourcesPayload> {
    const res = await fetch(`${baseUrl}/api/colab/resources`, {
      headers: this.headers(proxyToken),
    });
    if (!res.ok) {
      throw new Error(`Runtime resources HTTP ${res.status}`);
    }
    const bodyText = await res.text();
    const raw = parseColabJson<{
      memory?: { totalBytes?: number; freeBytes?: number; usedBytes?: number };
      ram?: { totalBytes?: number; usedBytes?: number };
      disks?: Array<{
        filesystem?: { totalBytes?: number; usedBytes?: number };
        totalBytes?: number;
        usedBytes?: number;
      }>;
      disk?: Array<{ totalBytes?: number; usedBytes?: number }>;
      gpus?: Array<{ name?: string; memoryTotalBytes?: number; memoryUsedBytes?: number; gpuUtil?: number }>;
    }>(bodyText);

    const mb = 1024 * 1024;
    const gb = 1024 * 1024 * 1024;
    const totalMemBytes = raw.memory?.totalBytes ?? raw.ram?.totalBytes ?? 0;
    const usedMemBytes =
      raw.memory?.usedBytes ??
      (raw.memory?.totalBytes !== undefined && raw.memory?.freeBytes !== undefined
        ? Math.max(0, raw.memory.totalBytes - raw.memory.freeBytes)
        : (raw.ram?.usedBytes ?? 0));
    const diskEntry = raw.disks?.[0];
    const primaryDisk = diskEntry?.filesystem ?? diskEntry ?? raw.disk?.[0];
    const primaryGpu = raw.gpus?.[0];

    return {
      ramUsedMb: Math.round(usedMemBytes / mb),
      ramTotalMb: Math.round(totalMemBytes / mb),
      diskUsedGb: Number(((primaryDisk?.usedBytes ?? 0) / gb).toFixed(2)),
      diskTotalGb: Number(((primaryDisk?.totalBytes ?? 0) / gb).toFixed(2)),
      gpuName: primaryGpu?.name,
      gpuUtilizationPct: primaryGpu?.gpuUtil,
      gpuMemoryUsedMb: primaryGpu?.memoryUsedBytes ? Math.round(primaryGpu.memoryUsedBytes / mb) : undefined,
      gpuMemoryTotalMb: primaryGpu?.memoryTotalBytes ? Math.round(primaryGpu.memoryTotalBytes / mb) : undefined,
    };
  }

  async listContents(baseUrl: string, proxyToken: string, dirPath: string): Promise<DriveEntry[]> {
    const clean = encodeContentsPath(dirPath);
    const res = await fetch(`${baseUrl}/api/contents/${clean}?content=1&_=${Date.now()}`, {
      headers: this.headers(proxyToken, { 'Cache-Control': 'no-cache' }),
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`Contents list HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      content?: Array<{
        name: string;
        path: string;
        type: 'file' | 'directory' | 'notebook';
        size?: number;
        last_modified?: string;
        mimetype?: string;
      }>;
    };
    return (data.content ?? []).map((item) => ({
      name: item.name,
      path: item.path.startsWith('/') ? item.path : `/${item.path}`,
      type: item.type === 'directory' ? 'directory' : 'file',
      size: item.size ?? 0,
      modifiedAt: item.last_modified ?? new Date().toISOString(),
      mimeType: item.mimetype ?? undefined,
    }));
  }

  async readFile(
    baseUrl: string,
    proxyToken: string,
    filePath: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const clean = encodeContentsPath(filePath);
    const res = await fetch(`${baseUrl}/api/contents/${clean}?content=1&format=base64`, {
      headers: this.headers(proxyToken),
    });
    if (!res.ok) {
      throw new Error(`Contents read HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      type?: string;
      content?: unknown;
      format?: string;
      mimetype?: string;
    };
    if (data.type === 'directory' || Array.isArray(data.content)) {
      throw new Error(`Path ${filePath} is a directory, not a file`);
    }
    const rawContent = typeof data.content === 'string' ? data.content : '';
    const buffer =
      data.format === 'base64'
        ? Buffer.from(rawContent, 'base64')
        : Buffer.from(rawContent, 'utf8');
    return {
      buffer,
      mimeType: data.mimetype || 'application/octet-stream',
    };
  }

  async *readFileStream(baseUrl:string,proxyToken:string,filePath:string,signal?:AbortSignal):AsyncIterable<Buffer> {
    const res=await fetch(baseUrl+'/files/'+encodeContentsPath(filePath)+'?download=1',{headers:this.headers(proxyToken),signal});
    if(!res.ok||!res.body)throw new Error('Streaming download HTTP '+res.status);
    const reader=res.body.getReader();
    try{
      while(true){const part=await reader.read();if(part.done)break;yield Buffer.from(part.value);}
    }finally{await reader.cancel();reader.releaseLock();}
  }

  private async putContentChunk(
    baseUrl: string,
    proxyToken: string,
    cleanPath: string,
    chunkBuf: Buffer,
    chunkNumber: number | undefined,
    maxRetries: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const body = JSON.stringify(
      chunkNumber === undefined
        ? {
            type: 'file',
            format: 'base64',
            content: chunkBuf.toString('base64'),
          }
        : {
            type: 'file',
            format: 'base64',
            content: chunkBuf.toString('base64'),
            chunk: chunkNumber,
          },
    );

    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      if (signal?.aborted) {
        throw makeAbortError();
      }

      try {
        const res = await fetch(`${baseUrl}/api/contents/${encodeContentsPath(cleanPath)}`, {
          method: 'PUT',
          headers: this.headers(proxyToken, { 'Content-Type': 'application/json' }),
          body,
          signal,
        });

        if (res.ok) {
          return;
        }

        const detail = (await res.text().catch(() => '')).slice(0, 300).trim();
        const err = new ContentsHttpError('Contents write', res.status, detail);
        const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
        if (!retryable || attempt > maxRetries) {
          throw err;
        }
        lastErr = err;
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          throw isAbortError(err) ? err : makeAbortError();
        }
        const wrapped = err instanceof Error ? err : new Error(String(err));
        const isNonRetryableHttp =
          wrapped instanceof ContentsHttpError
            ? wrapped.status >= 400 &&
              wrapped.status < 500 &&
              wrapped.status !== 408 &&
              wrapped.status !== 429
            : wrapped.message.startsWith('Contents write HTTP 4') &&
              !wrapped.message.startsWith('Contents write HTTP 408') &&
              !wrapped.message.startsWith('Contents write HTTP 429');
        if (isNonRetryableHttp || attempt > maxRetries) {
          throw wrapped;
        }
        lastErr = wrapped;
      }

      const backoffMs = 400 * 2 ** (attempt - 1);
      await sleepWithAbort(backoffMs, signal);
    }

    throw lastErr ?? new Error('Contents write failed');
  }

  async writeFileStream(
    baseUrl: string,
    proxyToken: string,
    filePath: string,
    stream: AsyncIterable<Buffer>,
    options: WriteFileStreamOptions = {},
  ): Promise<void> {
    const clean = filePath.replace(/^\/+/, '');
    const chunkBytes = Math.max(1, options.chunkBytes ?? DEFAULT_UPLOAD_CHUNK_BYTES);
    const maxRetries = Math.max(0, options.maxRetries ?? 3);
    const estimatedChunks =
      options.totalBytes && options.totalBytes > 0
        ? Math.max(1, Math.ceil(options.totalBytes / chunkBytes))
        : 0;

    let activePath = clean;
    let usingStaging = false;
    let pendingChunk: Buffer | null = null;
    let accParts: Buffer[] = [];
    let accBytes = 0;
    let nextChunkNum = 1;
    let bytesTransferred = 0;
    let chunksCompleted = 0;

    const flushChunk = async (buf: Buffer, chunkNumber: number | undefined): Promise<void> => {
      try {
        await this.putContentChunk(
          baseUrl,
          proxyToken,
          activePath,
          buf,
          chunkNumber,
          maxRetries,
          options.signal,
        );
      } catch (err) {
        const canFallbackToStaging =
          err instanceof ContentsHttpError &&
          err.status >= 500 &&
          !usingStaging &&
          chunksCompleted === 0 &&
          Boolean(options.stagingFallback);
        if (!canFallbackToStaging || !options.stagingFallback) {
          throw err;
        }
        usingStaging = true;
        activePath = options.stagingFallback.getTempPath().replace(/^\/+/, '');
        await this.putContentChunk(
          baseUrl,
          proxyToken,
          activePath,
          buf,
          chunkNumber,
          maxRetries,
          options.signal,
        );
      }
      bytesTransferred += buf.length;
      chunksCompleted += 1;
      options.onProgress?.({
        bytesTransferred,
        chunksCompleted,
        chunksTotal: Math.max(estimatedChunks, chunksCompleted),
      });
    };

    try {
      for await (const rawPiece of stream) {
        if (options.signal?.aborted) {
          throw makeAbortError();
        }
        const piece = Buffer.isBuffer(rawPiece) ? rawPiece : Buffer.from(rawPiece);
        if (piece.length === 0) continue;

        accParts.push(piece);
        accBytes += piece.length;

        while (accBytes >= chunkBytes) {
          const combined = accParts.length === 1 ? accParts[0] : Buffer.concat(accParts, accBytes);
          const full = combined.subarray(0, chunkBytes);
          const rest = combined.subarray(chunkBytes);
          accParts = rest.length > 0 ? [rest] : [];
          accBytes = rest.length;

          if (pendingChunk !== null) {
            await flushChunk(pendingChunk, nextChunkNum++);
          }
          pendingChunk = full;
        }
      }

      if (options.signal?.aborted) {
        throw makeAbortError();
      }

      const tail =
        accBytes > 0 ? (accParts.length === 1 ? accParts[0] : Buffer.concat(accParts, accBytes)) : null;

      if (pendingChunk === null && tail === null) {
        await flushChunk(Buffer.alloc(0), undefined);
      } else if (pendingChunk === null && tail !== null) {
        await flushChunk(tail, undefined);
      } else if (pendingChunk !== null && tail === null) {
        await flushChunk(pendingChunk, nextChunkNum === 1 ? undefined : -1);
      } else if (pendingChunk !== null && tail !== null) {
        await flushChunk(pendingChunk, nextChunkNum++);
        await flushChunk(tail, -1);
      }

      if (usingStaging && options.stagingFallback) {
        await options.stagingFallback.finalize(`/${activePath}`, `/${clean}`);
      }
    } catch (err) {
      if (usingStaging && options.stagingFallback) {
        await options.stagingFallback.cleanup(`/${activePath}`).catch(() => undefined);
      }
      throw err;
    }
  }

  async writeFile(
    baseUrl: string,
    proxyToken: string,
    filePath: string,
    content: Buffer,
  ): Promise<void> {
    async function* singleBuffer(): AsyncIterable<Buffer> {
      yield content;
    }
    await this.writeFileStream(baseUrl, proxyToken, filePath, singleBuffer(), {
      totalBytes: content.length,
    });
  }

  async deletePath(baseUrl: string, proxyToken: string, targetPath: string): Promise<void> {
    const clean = encodeContentsPath(targetPath);
    const res = await fetch(`${baseUrl}/api/contents/${clean}`, {
      method: 'DELETE',
      headers: this.headers(proxyToken),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ContentsDeleteError(res.status, body);
    }
  }

  async renamePath(
    baseUrl: string,
    proxyToken: string,
    oldPath: string,
    newPath: string,
  ): Promise<void> {
    const cleanOld = encodeContentsPath(oldPath);
    const cleanNew = newPath.replace(/^\/+/, '');
    const res = await fetch(`${baseUrl}/api/contents/${cleanOld}`, {
      method: 'PATCH',
      headers: this.headers(proxyToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: cleanNew }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ContentsHttpError('Contents rename', res.status, body);
    }
  }

  async createDirectory(baseUrl: string, proxyToken: string, dirPath: string): Promise<void> {
    const clean = encodeContentsPath(dirPath);
    const res = await fetch(`${baseUrl}/api/contents/${clean}`, {
      method: 'PUT',
      headers: this.headers(proxyToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ type: 'directory' }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ContentsHttpError('Contents mkdir', res.status, body);
    }
  }
}
