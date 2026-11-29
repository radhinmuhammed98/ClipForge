/**
 * ClipForge Server-Side Authenticated BYOK Key Encryption (Node.js Workers)
 *
 * Uses AES-256-GCM with:
 * - Unique 12-byte random IV per encryption
 * - 16-byte authentication tag verified on decryption
 * - Tenant-bound Additional Authenticated Data (AAD = `${userId}:${provider}:v${version}`)
 *   preventing ciphertext row swapping between users
 * - Versioned master encryption keys (`BYOK_ENCRYPTION_KEY_V1`, `_V2`, etc., or `BYOK_ENCRYPTION_KEY`)
 */

import crypto from 'crypto';

const IV_BYTES = 12;
const KEY_BYTES = 32;

/**
 * Decodes a 32-byte master key from Base64 or 64-char hex.
 */
export function parseMasterKeyBytes(rawSecret) {
  if (!rawSecret || typeof rawSecret !== 'string') {
    throw new Error('[BYOK Crypto] Missing master encryption key.');
  }
  const trimmed = rawSecret.trim();
  let buf;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    buf = Buffer.from(trimmed, 'hex');
  } else {
    buf = Buffer.from(trimmed, 'base64');
  }

  if (buf.length !== KEY_BYTES) {
    throw new Error(`[BYOK Crypto] Master encryption key must decode to exactly ${KEY_BYTES} bytes (got ${buf.length}).`);
  }
  return buf;
}

/**
 * Loads versioned master keys from environment variables without exposing key material.
 */
export function loadMasterKeyRing(envSource = process.env) {
  const keys = new Map();
  let activeVersion = Number(envSource.BYOK_ACTIVE_KEY_VERSION || '1') || 1;

  for (const [k, v] of Object.entries(envSource || {})) {
    const verMatch = k.match(/^BYOK_ENCRYPTION_KEY_V(\d+)$/);
    if (verMatch && v) {
      keys.set(Number(verMatch[1]), parseMasterKeyBytes(v));
    }
  }

  if (!keys.has(1) && envSource?.BYOK_ENCRYPTION_KEY) {
    keys.set(1, parseMasterKeyBytes(envSource.BYOK_ENCRYPTION_KEY));
  }

  if (keys.size === 0) {
    throw new Error('[BYOK Crypto] No BYOK_ENCRYPTION_KEY or BYOK_ENCRYPTION_KEY_V1 configured.');
  }

  if (!keys.has(activeVersion)) {
    activeVersion = Math.max(...keys.keys());
  }

  return { keys, activeVersion };
}

/**
 * Builds deterministic tenant-bound AAD so ciphertext encrypted for User A
 * cannot be transplanted into User B's credential record.
 */
export function buildByokAad(userId, provider = 'gemini', version = 1) {
  if (!userId || typeof userId !== 'string') {
    throw new Error('[BYOK Crypto] Missing userId for AAD binding.');
  }
  return Buffer.from(`${userId}:${provider}:v${version}`, 'utf8');
}

/**
 * Masks an API key cleanly for UI status display (never returns plaintext secret).
 */
export function maskGeminiApiKey(apiKey) {
  const clean = String(apiKey || '').trim();
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••••••${clean.slice(-4)}`;
}

/**
 * Validates basic format of a user-supplied Gemini API key without storing it.
 */
export function assertValidGeminiKeyFormat(apiKey) {
  if (!apiKey || typeof apiKey !== 'string') {
    throw new Error('Gemini API key is required.');
  }
  const clean = apiKey.trim();
  if (clean.length < 20 || clean.length > 256 || /\s/.test(clean)) {
    throw new Error('Gemini API key format looks invalid.');
  }
  return clean;
}

/**
 * Encrypts a plaintext API key using AES-256-GCM with fresh 12-byte IV and tenant AAD.
 */
export function encryptByokApiKey({
  apiKey,
  userId,
  provider = 'gemini',
  keyRing,
}) {
  const cleanKey = assertValidGeminiKeyFormat(apiKey);
  const ring = keyRing || loadMasterKeyRing();
  const version = ring.activeVersion;
  const masterKey = ring.keys.get(version);

  if (!masterKey) {
    throw new Error(`[BYOK Crypto] Active encryption key version v${version} is missing.`);
  }

  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  cipher.setAAD(buildByokAad(userId, provider, version));

  const ciphertext = Buffer.concat([cipher.update(cleanKey, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    encrypted_api_key: ciphertext.toString('base64'),
    key_iv: iv.toString('base64'),
    key_auth_tag: authTag.toString('base64'),
    encryption_key_version: version,
    key_masked_hint: maskGeminiApiKey(cleanKey),
  };
}

/**
 * Decrypts a stored AES-256-GCM BYOK record verifying auth tag and tenant AAD.
 */
export function decryptByokApiKey({
  encrypted_api_key,
  key_iv,
  key_auth_tag,
  encryption_key_version = 1,
  userId,
  provider = 'gemini',
  keyRing,
}) {
  const ring = keyRing || loadMasterKeyRing();
  const version = Number(encryption_key_version) || 1;
  const masterKey = ring.keys.get(version);

  if (!masterKey) {
    throw new Error(`[BYOK Crypto] Encryption key version v${version} is unavailable for decryption.`);
  }

  if (!encrypted_api_key || !key_iv || !key_auth_tag) {
    throw new Error('[BYOK Crypto] Incomplete encrypted credential record.');
  }

  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    masterKey,
    Buffer.from(key_iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(key_auth_tag, 'base64'));
  decipher.setAAD(buildByokAad(userId, provider, version));

  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encrypted_api_key, 'base64')),
    decipher.final(),
  ]);

  return plaintext.toString('utf8');
}
