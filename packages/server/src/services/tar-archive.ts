import { once } from 'node:events';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { ColabApiError } from '../colab/errors.js';

export interface TarEntryInput {
  relativePath: string;
  filePath: string;
  size: number;
  mtime?: Date;
  mode?: number;
}

const MAX_USTAR_SIZE = 0o77777777777; // ~8 GiB - 1

function makeAbortError(): Error {
  const err = new Error('Transfer aborted');
  err.name = 'AbortError';
  return err;
}

export function sanitizeRelativePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new ColabApiError('VALIDATION_ERROR', 'Relative path must not be empty', 400);
  }
  if (rawPath.includes('\0')) {
    throw new ColabApiError('VALIDATION_ERROR', 'Relative path contains null byte', 400);
  }

  let normalized = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/');

  if (/^[a-zA-Z]:/.test(normalized)) {
    throw new ColabApiError('VALIDATION_ERROR', `Drive prefix not allowed in path: ${rawPath}`, 400);
  }
  if (normalized.startsWith('/')) {
    throw new ColabApiError('VALIDATION_ERROR', `Absolute path not allowed: ${rawPath}`, 400);
  }

  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }

  if (normalized.length === 0 || normalized.endsWith('/')) {
    throw new ColabApiError('VALIDATION_ERROR', `Invalid relative file path: ${rawPath}`, 400);
  }

  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new ColabApiError('VALIDATION_ERROR', `Unsafe path segment in: ${rawPath}`, 400);
    }
  }

  return segments.join('/');
}

function writeOctalField(buf: Buffer, offset: number, length: number, value: number): void {
  const maxDigits = length - 1;
  const clamped = Math.max(0, Math.floor(value));
  const oct = clamped.toString(8).padStart(maxDigits, '0');
  const str = oct.slice(-maxDigits);
  buf.write(str, offset, maxDigits, 'ascii');
  buf[offset + maxDigits] = 0;
}

function buildUstarHeader(params: {
  name: string;
  mode: number;
  size: number;
  mtimeSec: number;
  typeflag: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);

  header.write(params.name, 0, Math.min(100, Buffer.byteLength(params.name, 'ascii')), 'ascii');
  writeOctalField(header, 100, 8, params.mode);
  writeOctalField(header, 108, 8, 0); // uid
  writeOctalField(header, 116, 8, 0); // gid
  writeOctalField(header, 124, 12, params.size <= MAX_USTAR_SIZE ? params.size : 0);
  writeOctalField(header, 136, 12, params.mtimeSec);

  // Checksum field filled with spaces while calculating checksum
  header.fill(0x20, 148, 156);
  header[156] = params.typeflag.charCodeAt(0);

  // USTAR magic + version
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  let checksum = 0;
  for (let i = 0; i < 512; i++) {
    checksum += header[i];
  }
  const chkStr = checksum.toString(8).padStart(6, '0');
  header.write(chkStr, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;

  return header;
}

function formatPaxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let len = body.length + 1;
  while (true) {
    const lenStr = String(len);
    const total = lenStr.length + body.length;
    if (total === len) {
      return Buffer.concat([Buffer.from(lenStr, 'ascii'), body]);
    }
    len = total;
  }
}

function toAsciiFallbackName(relPath: string): string {
  const asciiOnly = relPath.replace(/[^\x20-\x7e]/g, '_');
  if (asciiOnly.length <= 100) {
    return asciiOnly || 'file';
  }
  return asciiOnly.slice(-100);
}

function isPureAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return false;
    }
  }
  return true;
}

function buildEntryHeaders(entry: TarEntryInput, index: number): Buffer[] {
  const relPath = sanitizeRelativePath(entry.relativePath);
  const mtimeSec = Math.floor((entry.mtime?.getTime() ?? Date.now()) / 1000);
  const mode = entry.mode ?? 0o644;
  const needsPaxPath = Buffer.byteLength(relPath, 'utf8') > 100 || !isPureAscii(relPath);
  const needsPaxSize = entry.size > MAX_USTAR_SIZE;

  const blocks: Buffer[] = [];

  if (needsPaxPath || needsPaxSize) {
    const paxParts: Buffer[] = [];
    if (needsPaxPath) {
      paxParts.push(formatPaxRecord('path', relPath));
    }
    if (needsPaxSize) {
      paxParts.push(formatPaxRecord('size', String(entry.size)));
    }
    const paxPayload = Buffer.concat(paxParts);
    const paxHeader = buildUstarHeader({
      name: `PaxHeaders.0/entry_${index}`,
      mode: 0o644,
      size: paxPayload.length,
      mtimeSec,
      typeflag: 'x',
    });
    blocks.push(paxHeader, paxPayload);
    const paxRem = paxPayload.length % 512;
    if (paxRem !== 0) {
      blocks.push(Buffer.alloc(512 - paxRem));
    }
  }

  const ustarHeader = buildUstarHeader({
    name: needsPaxPath ? toAsciiFallbackName(relPath) : relPath,
    mode,
    size: entry.size,
    mtimeSec,
    typeflag: '0',
  });
  blocks.push(ustarHeader);

  return blocks;
}

export async function writeTarGzFile(
  entries: TarEntryInput[],
  outputTarGzPath: string,
  options?: {
    signal?: AbortSignal;
    onFilePacked?: (bytesPacked: number) => void;
  },
): Promise<{ archiveBytes: number; rawBytes: number }> {
  if (options?.signal?.aborted) {
    throw makeAbortError();
  }

  const outStream = fs.createWriteStream(outputTarGzPath);
  const gzip = zlib.createGzip({ level: 1 });
  const pipeDone = pipeline(gzip, outStream);

  const writeToGzip = async (buf: Buffer): Promise<void> => {
    if (buf.length === 0) return;
    if (options?.signal?.aborted) {
      throw makeAbortError();
    }
    if (!gzip.write(buf)) {
      await once(gzip, 'drain', options?.signal ? { signal: options.signal } : undefined);
    }
  };

  let rawBytes = 0;

  try {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (options?.signal?.aborted) {
        throw makeAbortError();
      }

      const headerBlocks = buildEntryHeaders(entry, i);
      for (const blk of headerBlocks) {
        await writeToGzip(blk);
      }

      let writtenForFile = 0;
      const rs = fs.createReadStream(entry.filePath);
      try {
        for await (const chunk of rs) {
          if (options?.signal?.aborted) {
            throw makeAbortError();
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          writtenForFile += buf.length;
          await writeToGzip(buf);
          rawBytes += buf.length;
          options?.onFilePacked?.(rawBytes);
        }
      } finally {
        rs.destroy();
      }

      if (writtenForFile !== entry.size) {
        throw new Error(
          `Tar entry size mismatch for ${entry.relativePath}: expected ${entry.size}, got ${writtenForFile}`,
        );
      }

      const rem = entry.size % 512;
      if (rem !== 0) {
        await writeToGzip(Buffer.alloc(512 - rem));
      }
    }

    await writeToGzip(Buffer.alloc(1024));
    gzip.end();
    await pipeDone;

    const stat = await fs.promises.stat(outputTarGzPath);
    return { archiveBytes: stat.size, rawBytes };
  } catch (err) {
    gzip.destroy();
    outStream.destroy();
    await pipeDone.catch(() => undefined);
    throw err;
  }
}

export function buildTarGzBuffer(
  entries: Array<{ relativePath: string; content: Buffer; mtime?: Date }>,
): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const headerBlocks = buildEntryHeaders(
      {
        filePath: '',
        relativePath: entry.relativePath,
        size: entry.content.length,
        mtime: entry.mtime,
      },
      i,
    );
    parts.push(...headerBlocks);
    if (entry.content.length > 0) {
      parts.push(entry.content);
      const rem = entry.content.length % 512;
      if (rem !== 0) {
        parts.push(Buffer.alloc(512 - rem));
      }
    }
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts), { level: 1 });
}

function readCString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function parseOctal(buf: Buffer): number {
  const text = buf
    .toString('ascii')
    .replace(/\0.*$/, '')
    .trim();
  if (!text) return 0;
  const parsed = Number.parseInt(text, 8);
  if (Number.isNaN(parsed)) {
    throw new ColabApiError('VALIDATION_ERROR', `Invalid octal tar field: ${text}`, 400);
  }
  return parsed;
}

function parsePaxRecords(payload: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let pos = 0;
  while (pos < payload.length) {
    const spaceIdx = payload.indexOf(0x20, pos);
    if (spaceIdx === -1) break;
    const len = Number.parseInt(payload.subarray(pos, spaceIdx).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > payload.length) {
      break;
    }
    const lineEnd = payload[pos + len - 1] === 0x0a ? pos + len - 1 : pos + len;
    const record = payload.subarray(spaceIdx + 1, lineEnd).toString('utf8');
    const eqIdx = record.indexOf('=');
    if (eqIdx !== -1) {
      const key = record.slice(0, eqIdx);
      const val = record.slice(eqIdx + 1);
      result[key] = val;
    }
    pos += len;
  }
  return result;
}

export function extractTarGzBuffer(
  archiveBuffer: Buffer,
): Array<{ relativePath: string; content: Buffer }> {
  const tarBuf = zlib.gunzipSync(archiveBuffer);
  const files: Array<{ relativePath: string; content: Buffer }> = [];

  let offset = 0;
  let paxOverrides: Record<string, string> | null = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      break;
    }

    const expectedChecksum = parseOctal(header.subarray(148, 156));
    let actualChecksum = 0;
    for (let i = 0; i < 512; i++) {
      actualChecksum += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (actualChecksum !== expectedChecksum) {
      throw new ColabApiError('VALIDATION_ERROR', 'Invalid tar header checksum', 400);
    }

    const typeByte = header[156];
    const typeflag = typeByte === 0 ? '\0' : String.fromCharCode(typeByte);
    const headerSize = parseOctal(header.subarray(124, 136));
    const entrySize: number =
      paxOverrides && paxOverrides.size !== undefined ? Number(paxOverrides.size) : headerSize;

    const dataStart = offset + 512;
    const dataEnd: number = dataStart + entrySize;
    if (dataEnd > tarBuf.length) {
      throw new ColabApiError('VALIDATION_ERROR', 'Truncated tar archive entry', 400);
    }
    const paddedBytes = Math.ceil(entrySize / 512) * 512;
    const nextOffset = dataStart + paddedBytes;

    if (typeflag === 'x') {
      paxOverrides = {
        ...(paxOverrides ?? {}),
        ...parsePaxRecords(tarBuf.subarray(dataStart, dataEnd)),
      };
      offset = nextOffset;
      continue;
    }

    if (typeflag === 'g') {
      offset = nextOffset;
      continue;
    }

    const namePart = readCString(header, 0, 100);
    const prefixPart = readCString(header, 345, 155);
    const ustarPath = prefixPart ? `${prefixPart}/${namePart}` : namePart;
    const rawPath = paxOverrides?.path ?? ustarPath;
    paxOverrides = null;

    if (typeflag === '5') {
      offset = nextOffset;
      continue;
    }

    if (typeflag === '0' || typeflag === '\0') {
      const relativePath = sanitizeRelativePath(rawPath);
      const content = Buffer.from(tarBuf.subarray(dataStart, dataEnd));
      files.push({ relativePath, content });
    }

    offset = nextOffset;
  }

  return files;
}
