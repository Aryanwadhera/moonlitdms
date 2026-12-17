import { fail } from "./errors";

// AES-256-GCM helpers (WebCrypto). Keys are base64 of 32 random bytes, kept in the Convex env only.
// Rotation: bump DMS_KEY_VERSION, set the new key in DMS_FIELDS_KEY / DMS_FILES_KEY and keep each old key in
// DMS_FIELDS_KEY_V<n> / DMS_FILES_KEY_V<n> so existing rows can still be opened.
// hmacHex uses its own non-rotating DMS_ICCID_HMAC_KEY (base64, 32 bytes). Changing it invalidates every stored
// iccidHash, so it must never rotate without a re-hash job.

export type Sealed = { v: number; iv: string; ct: string };

export function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64url(bytes: Uint8Array): string {
  return b64encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomId(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(16)));
}

export function last4(s: string): string {
  return s.slice(-4);
}

type KeyName = "DMS_FIELDS_KEY" | "DMS_FILES_KEY";

export function currentKeyVersion(): number {
  const n = Number(process.env.DMS_KEY_VERSION ?? "1");
  if (!Number.isInteger(n) || n < 1) fail("INTERNAL", "Server is not configured");
  return n;
}

async function importKey(name: KeyName, version: number, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const envName = version === currentKeyVersion() ? name : `${name}_V${version}`;
  const raw = process.env[envName];
  if (!raw) fail("INTERNAL", "Server is not configured");
  let bytes: Uint8Array;
  try {
    bytes = b64decode(raw);
  } catch {
    fail("INTERNAL", "Server is not configured");
  }
  if (bytes.length !== 32) fail("INTERNAL", "Server is not configured");
  return crypto.subtle.importKey("raw", bytes as BufferSource, "AES-GCM", false, [usage]);
}

async function encrypt(name: KeyName, data: Uint8Array): Promise<{ v: number; iv: Uint8Array; ct: Uint8Array }> {
  const v = currentKeyVersion();
  const key = await importKey(name, v, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data as BufferSource));
  return { v, iv, ct };
}

async function decrypt(name: KeyName, version: number, iv: Uint8Array, ct: Uint8Array): Promise<Uint8Array> {
  const key = await importKey(name, version, "decrypt");
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, ct as BufferSource));
  } catch {
    fail("INTERNAL", "Could not decrypt stored data");
  }
}

// Sealed fields (policy numbers, ICCIDs).
export async function seal(plaintext: string): Promise<Sealed> {
  const { v, iv, ct } = await encrypt("DMS_FIELDS_KEY", new TextEncoder().encode(plaintext));
  return { v, iv: b64encode(iv), ct: b64encode(ct) };
}

export async function open(sealed: Sealed): Promise<string> {
  const bytes = await decrypt("DMS_FIELDS_KEY", sealed.v, b64decode(sealed.iv), b64decode(sealed.ct));
  return new TextDecoder().decode(bytes);
}

// File bytes.
export async function encryptBytes(data: Uint8Array): Promise<{ keyVersion: number; iv: string; data: Uint8Array }> {
  const { v, iv, ct } = await encrypt("DMS_FILES_KEY", data);
  return { keyVersion: v, iv: b64encode(iv), data: ct };
}

export async function decryptBytes(keyVersion: number, iv: string, data: Uint8Array): Promise<Uint8Array> {
  return decrypt("DMS_FILES_KEY", keyVersion, b64decode(iv), data);
}

// Deterministic keyed hash, used to check ICCID uniqueness without decrypting.
export async function hmacHex(value: string): Promise<string> {
  const raw = process.env.DMS_ICCID_HMAC_KEY;
  if (!raw) fail("INTERNAL", "Server is not configured");
  let bytes: Uint8Array;
  try {
    bytes = b64decode(raw);
  } catch {
    fail("INTERNAL", "Server is not configured");
  }
  if (bytes.length !== 32) fail("INTERNAL", "Server is not configured");
  const key = await crypto.subtle.importKey("raw", bytes as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Keyed HMAC-SHA256 (hex) with a named env key (base64, 32 bytes). Used for API-key secrets (DMS_APIKEY_HMAC_KEY).
export async function hmacHexWithEnv(envName: string, value: string): Promise<string> {
  const raw = process.env[envName];
  if (!raw) fail("INTERNAL", "Server is not configured");
  let bytes: Uint8Array;
  try {
    bytes = b64decode(raw);
  } catch {
    fail("INTERNAL", "Server is not configured");
  }
  if (bytes.length !== 32) fail("INTERNAL", "Server is not configured");
  const key = await crypto.subtle.importKey("raw", bytes as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

export const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)));
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
