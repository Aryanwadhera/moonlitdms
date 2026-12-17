import { ConvexError } from "convex/values";
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from "jose";
import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { ADMIN_ROLES, LIMITS } from "../shared";
import type { Actor } from "./actor";
import { b64url } from "./crypto";
import { fail } from "./errors";

const CLOCK_TOLERANCE_SEC = 30;

function unauthenticated(): never {
  return fail("UNAUTHENTICATED", "Invalid or missing token");
}

// MYMOONLIT_PUBLIC_JWK is one JWK or a JWKS ({ keys: [...] }); a JWKS is searched by kid.
function pickJwk(kid: string | undefined): JWK {
  const raw = process.env.MYMOONLIT_PUBLIC_JWK;
  if (!raw) return fail("INTERNAL", "Server is not configured");
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail("INTERNAL", "Server is not configured");
  }
  if (Array.isArray(parsed?.keys)) {
    const hit = (parsed.keys as JWK[]).find((k) => k.kid === kid);
    return hit ?? unauthenticated();
  }
  if (parsed?.kid && parsed.kid !== kid) return unauthenticated();
  return parsed as JWK;
}

// Verifies an RPC request exactly as docs/API.md section 1 describes. Returns the acting admin.
export async function verifyRpc(ctx: ActionCtx, request: Request, rawBody: string): Promise<Actor> {
  const auth = request.headers.get("authorization") ?? "";
  const m = /^Bearer (.+)$/.exec(auth);
  if (!m) return unauthenticated();
  const token = m[1];

  let payload;
  try {
    const header = decodeProtectedHeader(token);
    if (header.alg !== "ES256") return unauthenticated();
    const key = await importJWK(pickJwk(header.kid), "ES256");
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ["ES256"],
      issuer: "mymoonlit",
      audience: "moonlitdms",
      clockTolerance: CLOCK_TOLERANCE_SEC,
      requiredClaims: ["exp", "iat", "sub", "jti", "bh"],
    }));
  } catch (e) {
    if (e instanceof ConvexError) throw e; // config errors, unknown kid
    return unauthenticated();
  }

  const { exp, iat, jti, bh, sub } = payload as Record<string, unknown>;
  if (typeof exp !== "number" || typeof iat !== "number" || typeof jti !== "string" || typeof bh !== "string" || typeof sub !== "string") {
    return unauthenticated();
  }
  if (exp - iat > LIMITS.rpcTokenMaxAgeSec) return unauthenticated();
  if (iat > Date.now() / 1000 + CLOCK_TOLERANCE_SEC) return unauthenticated();

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody)));
  if (b64url(digest) !== bh) return unauthenticated();

  const role = payload.role;
  if (!ADMIN_ROLES.some((r) => r === role)) return fail("FORBIDDEN", "Admin access required");

  try {
    await ctx.runMutation(internal.security.consumeNonce, { jti, expiresAt: (exp + CLOCK_TOLERANCE_SEC) * 1000 });
  } catch (e) {
    if (e instanceof ConvexError && (e.data as { code?: string })?.code === "CONFLICT") return unauthenticated();
    throw e;
  }

  const name = typeof payload.name === "string" ? payload.name : undefined;
  // Optional claims. Anything but the exact expected values is ignored, so a missing or odd claim never grants more.
  const via = payload.via === "portal" ? ("portal" as const) : undefined;
  const soleAdmin = payload.soleAdmin === true ? true : undefined;
  return { sub, name, role: role as Actor["role"], ...(via ? { via } : {}), ...(soleAdmin ? { soleAdmin } : {}) };
}
