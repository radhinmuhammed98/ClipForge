// WebCrypto AES-256-GCM BYOK encryption compatible byte-for-byte with Node.js server/cryptoByok.js

const IV_BYTES = 12;
const KEY_BYTES = 32;
const TAG_BYTES = 16;

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encodeBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function decodeMasterKeyBytes(rawSecret: string): Uint8Array {
  const trimmed = (rawSecret || '').trim();
  let bytes: Uint8Array;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    bytes = new Uint8Array(KEY_BYTES);
    for (let i = 0; i < KEY_BYTES; i++) {
      bytes[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    }
  } else {
    bytes = decodeBase64(trimmed);
  }
  if (bytes.length !== KEY_BYTES) {
    throw new Error(`BYOK master key must decode to ${KEY_BYTES} bytes (got ${bytes.length}).`);
  }
  return bytes;
}

export function loadDenoMasterKeyRing(): { keys: Map<number, Uint8Array>; activeVersion: number } {
  const keys = new Map<number, Uint8Array>();
  const rawEnv = Deno.env.toObject();
  let activeVersion = Number(rawEnv.BYOK_ACTIVE_KEY_VERSION || '1') || 1;

  for (const [k, v] of Object.entries(rawEnv)) {
    const m = k.match(/^BYOK_ENCRYPTION_KEY_V(\d+)$/);
    if (m && v) {
      keys.set(Number(m[1]), decodeMasterKeyBytes(v));
    }
  }

  if (!keys.has(1) && rawEnv.BYOK_ENCRYPTION_KEY) {
    keys.set(1, decodeMasterKeyBytes(rawEnv.BYOK_ENCRYPTION_KEY));
  }

  if (keys.size === 0) {
    throw new Error('BYOK encryption master key is not configured on server.');
  }

  if (!keys.has(activeVersion)) {
    activeVersion = Math.max(...keys.keys());
  }

  return { keys, activeVersion };
}

export function maskGeminiApiKey(apiKey: string): string {
  const clean = (apiKey || '').trim();
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 4)}••••••••${clean.slice(-4)}`;
}

export async function encryptByokKey(apiKey: string, userId: string, provider = 'gemini') {
  const clean = (apiKey || '').trim();
  if (clean.length < 20 || clean.length > 256 || /\s/.test(clean)) {
    throw new Error('Invalid Gemini API key format.');
  }

  const ring = loadDenoMasterKeyRing();
  const version = ring.activeVersion;
  const masterBytes = ring.keys.get(version)!;

  const cryptoKey = await crypto.subtle.importKey('raw', masterBytes, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const aad = new TextEncoder().encode(`${userId}:${provider}:v${version}`);
  const plainBytes = new TextEncoder().encode(clean);

  const sealedBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad, tagLength: TAG_BYTES * 8 },
    cryptoKey,
    plainBytes
  );
  const sealedBytes = new Uint8Array(sealedBuffer);
  const ciphertext = sealedBytes.slice(0, sealedBytes.length - TAG_BYTES);
  const authTag = sealedBytes.slice(sealedBytes.length - TAG_BYTES);

  return {
    encrypted_api_key: encodeBase64(ciphertext),
    key_iv: encodeBase64(iv),
    key_auth_tag: encodeBase64(authTag),
    encryption_key_version: version,
    key_masked_hint: maskGeminiApiKey(clean),
  };
}

export async function decryptByokKey(record: {
  encrypted_api_key: string;
  key_iv: string;
  key_auth_tag: string;
  encryption_key_version: number;
}, userId: string, provider = 'gemini'): Promise<string> {
  const ring = loadDenoMasterKeyRing();
  const version = Number(record.encryption_key_version) || 1;
  const masterBytes = ring.keys.get(version);
  if (!masterBytes) {
    throw new Error(`Master key version v${version} missing.`);
  }

  const cryptoKey = await crypto.subtle.importKey('raw', masterBytes, 'AES-GCM', false, ['decrypt']);
  const iv = decodeBase64(record.key_iv);
  const ciphertext = decodeBase64(record.encrypted_api_key);
  const tag = decodeBase64(record.key_auth_tag);
  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext, 0);
  combined.set(tag, ciphertext.length);

  const aad = new TextEncoder().encode(`${userId}:${provider}:v${version}`);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad, tagLength: TAG_BYTES * 8 },
    cryptoKey,
    combined
  );

  return new TextDecoder().decode(decrypted);
}
