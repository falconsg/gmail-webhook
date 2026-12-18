/** Random tokens, hashing and AES-GCM sealing, all on WebCrypto. */

const encoder = new TextEncoder();

export function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encoding');
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** 256 random bits, 43 characters. */
export const randomToken = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export async function sha256(value: string): Promise<string> {
  return toBase64Url(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

/** Compare two secrets without leaking where they differ: compare their hashes. */
export async function sameSecret(a: string, b: string): Promise<boolean> {
  return (await sha256(a)) === (await sha256(b));
}

async function importKey(key: string, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const raw = fromBase64Url(key);
  if (raw.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes, base64url');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
}

/**
 * Encrypt a JSON value. `purpose` is authenticated with it, so a value sealed for
 * one purpose (say, a cookie) can never be opened as another (say, a token).
 */
export async function seal(value: unknown, key: string, purpose: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(purpose) },
    await importKey(key, 'encrypt'),
    encoder.encode(JSON.stringify(value)),
  );
  return `v1.${toBase64Url(iv)}.${toBase64Url(cipher)}`;
}

export async function unseal<T>(sealed: string, key: string, purpose: string): Promise<T> {
  const [version, iv, cipher] = sealed.split('.');
  if (version !== 'v1' || !iv || !cipher) throw new Error('Invalid sealed value');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(iv), additionalData: encoder.encode(purpose) },
    await importKey(key, 'decrypt'),
    fromBase64Url(cipher),
  );
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}
