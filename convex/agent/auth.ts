import { ConvexError } from "convex/values";
import { calculateJwkThumbprint, decodeJwt, importJWK, jwtVerify, type JWK } from "jose";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { b64url } from "../lib/crypto";
import { fail } from "../lib/errors";

// Device request signing (docs/AGENT.md section 4): `Authorization: Agent <ES256 jwt>` signed by the device's own key.
export const AGENT_AUDIENCE = "moonlitdms-agent";
export const AGENT_CLOCK_TOLERANCE_SEC = 120;
const MAX_TOKEN_AGE_SEC = 60;

const unauthenticated = (): never => fail("UNAUTHENTICATED", "Invalid or missing token");

export async function verifyAgent(ctx: ActionCtx, request: Request, rawBody: string): Promise<Id<"agentDevices">> {
  const m = /^Agent (.+)$/.exec(request.headers.get("authorization") ?? "");
  if (!m) return unauthenticated();
  const token = m[1];

  let iss: unknown;
  try {
    iss = decodeJwt(token).iss;
  } catch {
    return unauthenticated();
  }
  if (typeof iss !== "string") return unauthenticated();
  const row = await ctx.runQuery(internal.agent.core.getForAuth, { agentDeviceId: iss });
  if (!row) return unauthenticated(); // unknown agent id

  let payload;
  try {
    const key = await importJWK(row.publicKeyJwk as JWK, "ES256");
    ({ payload } = await jwtVerify(token, key, {
      algorithms: ["ES256"],
      issuer: iss,
      audience: AGENT_AUDIENCE,
      clockTolerance: AGENT_CLOCK_TOLERANCE_SEC,
      requiredClaims: ["exp", "iat", "jti", "bh"],
    }));
  } catch {
    return unauthenticated();
  }
  const { exp, iat, jti, bh } = payload as Record<string, unknown>;
  if (typeof exp !== "number" || typeof iat !== "number" || typeof jti !== "string" || typeof bh !== "string") return unauthenticated();
  if (exp - iat > MAX_TOKEN_AGE_SEC) return unauthenticated();
  if (iat > Date.now() / 1000 + AGENT_CLOCK_TOLERANCE_SEC) return unauthenticated();

  // bh: SHA-256 of the raw body. A GET has no body, so its hash is that of the empty string (an empty bh is accepted too).
  const digest = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody))));
  if (!(bh === digest || (rawBody === "" && bh === ""))) return unauthenticated();

  // Only the holder of the device key (a valid signature over this very body) learns that the agent is revoked.
  if (row.revoked) return fail("AGENT_REVOKED", "This device is not managed");

  try {
    await ctx.runMutation(internal.security.consumeNonce, { jti: `agent:${row._id}:${jti}`, expiresAt: (exp + AGENT_CLOCK_TOLERANCE_SEC) * 1000 });
  } catch (e) {
    if (e instanceof ConvexError && (e.data as { code?: string })?.code === "CONFLICT") return unauthenticated();
    throw e;
  }
  return row._id;
}

/** Checks the shape of the device's public key and returns its RFC 7638 thumbprint. The private part must never arrive. */
export async function checkPublicJwk(raw: unknown): Promise<{ jwk: { kty: string; crv: string; x: string; y: string }; thumbprint: string }> {
  const j = raw as Record<string, unknown> | null;
  if (!j || typeof j !== "object" || j.kty !== "EC" || j.crv !== "P-256" || typeof j.x !== "string" || typeof j.y !== "string" || "d" in j) {
    return fail("VALIDATION", "publicKeyJwk must be a P-256 public key");
  }
  const jwk = { kty: "EC", crv: "P-256", x: j.x, y: j.y };
  try {
    await importJWK(jwk, "ES256");
  } catch {
    return fail("VALIDATION", "publicKeyJwk must be a P-256 public key");
  }
  return { jwk, thumbprint: await calculateJwkThumbprint(jwk) };
}
