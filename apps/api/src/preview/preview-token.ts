import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export interface PreviewTokenPayload {
  estimatedBytes: number | null;
  expiresAt: number;
  formatId: string;
  mediaUrl: string;
  resolution: string;
  sourceUrl: string;
  title: string;
  videoId: string;
}

export type PreviewTokenFailure = 'expired' | 'invalid';

export class PreviewTokenError extends Error {
  constructor(readonly failure: PreviewTokenFailure) {
    super(failure);
    this.name = 'PreviewTokenError';
  }
}

export function signPreviewToken(payload: PreviewTokenPayload, secret: string): string {
  const nonce = randomBytes(12);
  const key = createHash('sha256').update(secret).digest();
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return [nonce, ciphertext, cipher.getAuthTag()]
    .map((part) => part.toString('base64url'))
    .join('.');
}

export function verifyPreviewToken(
  token: string,
  secret: string,
  now: number,
): PreviewTokenPayload {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
      throw new PreviewTokenError('invalid');
    }

    const [noncePart, ciphertextPart, tagPart] = parts as [string, string, string];
    const key = createHash('sha256').update(secret).digest();
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(noncePart, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertextPart, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    const payload = JSON.parse(plaintext) as unknown;
    if (!isPreviewTokenPayload(payload)) throw new PreviewTokenError('invalid');
    if (payload.expiresAt <= now) throw new PreviewTokenError('expired');
    return payload;
  } catch (error) {
    if (error instanceof PreviewTokenError) throw error;
    throw new PreviewTokenError('invalid');
  }
}

function isPreviewTokenPayload(value: unknown): value is PreviewTokenPayload {
  if (typeof value !== 'object' || value === null) return false;
  const payload = value as Partial<PreviewTokenPayload>;
  return (
    (typeof payload.estimatedBytes === 'number' || payload.estimatedBytes === null) &&
    typeof payload.expiresAt === 'number' &&
    Number.isFinite(payload.expiresAt) &&
    typeof payload.formatId === 'string' &&
    typeof payload.mediaUrl === 'string' &&
    typeof payload.resolution === 'string' &&
    typeof payload.sourceUrl === 'string' &&
    typeof payload.title === 'string' &&
    typeof payload.videoId === 'string'
  );
}
