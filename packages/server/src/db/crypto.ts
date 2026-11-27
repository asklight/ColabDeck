import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class CredentialVault {
  private readonly key: Buffer;

  constructor(keyFilePath: string) {
    const dir = path.dirname(keyFilePath);
    fs.mkdirSync(dir, { recursive: true });

    if (fs.existsSync(keyFilePath)) {
      const hex = fs.readFileSync(keyFilePath, 'utf8').trim();
      const parsed = Buffer.from(hex, 'hex');
      if (parsed.length !== 32) {
        throw new Error(`Invalid master key length in ${keyFilePath}`);
      }
      this.key = parsed;
    } else {
      this.key = crypto.randomBytes(32);
      fs.writeFileSync(keyFilePath, this.key.toString('hex'), {
        encoding: 'utf8',
        mode: 0o600,
      });
    }
  }

  encryptJson(payload: unknown): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
  }

  decryptJson<T>(ciphertext: string): T {
    const parts = ciphertext.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new Error('Invalid encrypted payload format');
    }
    const [, ivHex, tagHex, dataHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const encrypted = Buffer.from(dataHex, 'hex');

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  }
}

export function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 12) return `${value.slice(0, 3)}***`;
  return `${value.slice(0, 8)}...${value.slice(-6)}`;
}
