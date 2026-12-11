// Encrypts Stripe keys at rest (AES-256-GCM). KEY_SECRET is 64 hex characters; it must be set in production.
import crypto from 'node:crypto';

function key() {
  const hex = process.env.KEY_SECRET;
  if (hex) {
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('KEY_SECRET must be 64 hex characters');
    return Buffer.from(hex, 'hex');
  }
  if (process.env.NODE_ENV === 'production') throw new Error('KEY_SECRET is not set');
  return crypto.createHash('sha256').update('float-verified-revenue local dev only').digest();
}

export function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

export function open(sealed) {
  const [v, iv, tag, body] = String(sealed).split('.');
  if (v !== 'v1') throw new Error('unknown key format');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
}
