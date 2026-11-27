import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.resolve(__dirname, '..', 'assets');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function blendPixel(buf, width, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= width) return;
  const idx = (y * width + x) * 4;
  if (idx + 3 >= buf.length) return;
  const srcA = a / 255;
  const dstA = buf[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
  buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
  buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

function drawDeckIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pad = size * 0.06;
  const radius = size * 0.22;
  const minC = pad;
  const maxC = size - pad;

  const insideRoundedRect = (x, y) => {
    if (x < minC || x > maxC || y < minC || y > maxC) return false;
    const cx = x < minC + radius ? minC + radius : x > maxC - radius ? maxC - radius : x;
    const cy = y < minC + radius ? minC + radius : y > maxC - radius ? maxC - radius : y;
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= radius * radius;
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!insideRoundedRect(x + 0.5, y + 0.5)) continue;
      const t = (x + y) / (2 * size);
      // Deep navy -> Colab/Deck electric blue gradient
      const r = Math.round(15 + t * 14);
      const g = Math.round(28 + t * 94);
      const b = Math.round(70 + t * 165);
      blendPixel(rgba, size, x, y, r, g, b, 255);
    }
  }

  // Subtle top highlight border
  const stroke = Math.max(1, Math.round(size * 0.03));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!insideRoundedRect(x + 0.5, y + 0.5)) continue;
      const inner =
        x >= minC + stroke &&
        x <= maxC - stroke &&
        y >= minC + stroke &&
        y <= maxC - stroke &&
        insideRoundedRect(
          x < minC + radius ? x + stroke : x > maxC - radius ? x - stroke : x,
          y < minC + radius ? y + stroke : y > maxC - radius ? y - stroke : y,
        );
      if (!inner) {
        blendPixel(rgba, size, x, y, 125, 211, 252, 110);
      }
    }
  }

  // Draw stylized terminal prompt ">" + "_" + GPU activity bars
  const unit = size / 64;
  const drawRect = (x0, y0, x1, y1, r, g, b, a = 255) => {
    const ix0 = Math.max(0, Math.floor(x0));
    const iy0 = Math.max(0, Math.floor(y0));
    const ix1 = Math.min(size - 1, Math.ceil(x1));
    const iy1 = Math.min(size - 1, Math.ceil(y1));
    for (let py = iy0; py <= iy1; py++) {
      for (let px = ix0; px <= ix1; px++) {
        blendPixel(rgba, size, px, py, r, g, b, a);
      }
    }
  };

  // Top bar dots (ColabDeck terminal frame)
  drawRect(13 * unit, 15 * unit, 51 * unit, 49 * unit, 10, 20, 42, 175);

  // Chevron ">"
  const thick = Math.max(1.5, 3.2 * unit);
  for (let y = Math.floor(22 * unit); y <= Math.ceil(40 * unit); y++) {
    for (let x = Math.floor(17 * unit); x <= Math.ceil(33 * unit); x++) {
      const cy = 31 * unit;
      const dx = (x - 18 * unit) / (12 * unit);
      const dy = Math.abs(y - cy) / (9 * unit);
      if (dx >= 0 && dx <= 1.05 && Math.abs(dx - (1 - dy)) * 12 * unit < thick * 0.75) {
        blendPixel(rgba, size, x, y, 56, 189, 248, 255);
      }
    }
  }

  // Command cursor bar "_"
  drawRect(33 * unit, 37 * unit, 46 * unit, 40.5 * unit, 74, 222, 128, 255);

  // Accent telemetry bar on top-right of inner frame
  drawRect(34 * unit, 21 * unit, 46 * unit, 24 * unit, 250, 204, 21, 240);
  drawRect(38 * unit, 26.5 * unit, 46 * unit, 29.5 * unit, 56, 189, 248, 220);

  return encodePng(size, size, rgba);
}

function buildIco(pngBuffersBySize) {
  const count = pngBuffersBySize.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;

  for (const { size, png } of pngBuffersBySize) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // palette
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngBuffersBySize.map((item) => item.png)]);
}

fs.mkdirSync(assetsDir, { recursive: true });

const png256 = drawDeckIcon(256);
const png64 = drawDeckIcon(64);
const png32 = drawDeckIcon(32);
const png16 = drawDeckIcon(16);

const ico = buildIco([
  { size: 256, png: png256 },
  { size: 64, png: png64 },
  { size: 32, png: png32 },
  { size: 16, png: png16 },
]);

fs.writeFileSync(path.join(assetsDir, 'icon.png'), png256);
fs.writeFileSync(path.join(assetsDir, 'tray.png'), png32);
fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico);
console.log('[ColabDeck] Generated desktop icons in', assetsDir);
