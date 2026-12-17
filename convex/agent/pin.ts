import { fail } from "../lib/errors";
import { processEnv } from "../mdm/env";

// Support PIN (docs/AGENT.md section 7). MyMoonlit computes PBKDF2-SHA256 (210000 iterations); a plaintext PIN never reaches moonlitdms.
export const PIN_ALG = "pbkdf2-sha256";
export const PIN_ITERATIONS = 210_000;
export type SupportPin = { alg: string; iterations: number; salt: string; hash: string };

const b64urlBytes = (s: unknown, bytes: number) => typeof s === "string" && new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`).test(s);

/** Validates and returns exactly { alg, iterations, salt, hash } (salt: 16 bytes, hash: 32 bytes, both base64url without padding). */
export function validateSupportPin(raw: unknown, what = "pin"): SupportPin {
  const p = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!p) return fail("VALIDATION", `${what} must be { alg, iterations, salt, hash }`);
  if (p.alg !== PIN_ALG) fail("VALIDATION", `${what}.alg must be ${PIN_ALG}`);
  if (p.iterations !== PIN_ITERATIONS) fail("VALIDATION", `${what}.iterations must be ${PIN_ITERATIONS}`);
  if (!b64urlBytes(p.salt, 16)) fail("VALIDATION", `${what}.salt must be 16 bytes as base64url`);
  if (!b64urlBytes(p.hash, 32)) fail("VALIDATION", `${what}.hash must be 32 bytes as base64url`);
  return { alg: PIN_ALG, iterations: PIN_ITERATIONS, salt: p.salt as string, hash: p.hash as string };
}

export const EXIT_CODE_MIN_ITERATIONS = 100_000;
export const MAX_EXIT_CODES = 5;

/** Exit-code PIN: like validateSupportPin but iterations may be any integer >= 100000 (the plaintext never arrives, so anything of another shape is refused). */
export function validateExitPin(raw: unknown): SupportPin {
  const p = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!p) return fail("VALIDATION", "pin must be { alg, iterations, salt, hash }, computed by MyMoonlit");
  if (p.alg !== PIN_ALG) fail("VALIDATION", `pin.alg must be ${PIN_ALG}`);
  if (typeof p.iterations !== "number" || !Number.isInteger(p.iterations) || p.iterations < EXIT_CODE_MIN_ITERATIONS || p.iterations > 10_000_000) {
    fail("VALIDATION", `pin.iterations must be a whole number of at least ${EXIT_CODE_MIN_ITERATIONS}`);
  }
  if (!b64urlBytes(p.salt, 16)) fail("VALIDATION", "pin.salt must be 16 bytes as base64url");
  if (!b64urlBytes(p.hash, 32)) fail("VALIDATION", "pin.hash must be 32 bytes as base64url");
  return { alg: PIN_ALG, iterations: p.iterations, salt: p.salt as string, hash: p.hash as string };
}

/** Policy bodies never carry a PIN. Legacy rows that still hold one are cleaned on every read. */
export function stripPin<T>(body: T): T {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const { adminUnlockPinHash: _drop, ...rest } = body as Record<string, unknown>;
  return rest as T;
}

// ---------- kiosk fallback URL ----------

export const DEFAULT_KIOSK_URL_HOSTS = "app.passportos.co";

export function kioskUrlHosts(): string[] {
  const raw = processEnv().AGENT_KIOSK_URL_HOSTS;
  return (raw && raw.trim() ? raw : DEFAULT_KIOSK_URL_HOSTS)
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** kiosk.fallbackUrl must be https, without credentials, and its host must be in AGENT_KIOSK_URL_HOSTS. */
export function assertKioskFallbackUrl(url: unknown): void {
  if (typeof url !== "string" || url.length > 500) return fail("VALIDATION", "kiosk.fallbackUrl must be an https URL");
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return fail("VALIDATION", "kiosk.fallbackUrl must be an https URL");
  }
  if (u.protocol !== "https:" || u.username || u.password) return fail("VALIDATION", "kiosk.fallbackUrl must be an https URL");
  if (!kioskUrlHosts().includes(u.hostname.toLowerCase())) return fail("VALIDATION", "kiosk.fallbackUrl host is not in the allowed list (AGENT_KIOSK_URL_HOSTS)");
}
