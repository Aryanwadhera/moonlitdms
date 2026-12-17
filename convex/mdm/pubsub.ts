import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { internal } from "../_generated/api";
import { httpAction } from "../_generated/server";
import { normalizeDevice } from "./amapi";
import { processEnv, type Env } from "./env";

// POST /mdm/pubsub: Google Pub/Sub push from AMAPI notifications.
// Auth: Google-signed OIDC bearer token (iss accounts.google.com, aud AMAPI_PUBSUB_AUDIENCE,
// email AMAPI_PUBSUB_SERVICE_ACCOUNT, email_verified). 401 on any failure; 2xx (ack) after valid auth.

export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

export type PubsubDeps = { jwks?: JWTVerifyGetKey; env?: Env };

let remote: JWTVerifyGetKey | undefined;
function defaultJwks(): JWTVerifyGetKey {
  remote ??= createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
  return remote;
}

/** True only for a valid Google OIDC token for our audience and service account. Never throws. */
export async function verifyPubsubAuth(req: Request, deps: PubsubDeps = {}): Promise<boolean> {
  const env = deps.env ?? processEnv();
  const audience = env.AMAPI_PUBSUB_AUDIENCE;
  const email = env.AMAPI_PUBSUB_SERVICE_ACCOUNT;
  if (!audience || !email) return false; // fail closed when unconfigured
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return false;
  try {
    const { payload } = await jwtVerify(m[1], deps.jwks ?? defaultJwks(), { issuer: ISSUERS, audience, algorithms: ["RS256"] });
    return payload.email === email && payload.email_verified === true;
  } catch {
    return false;
  }
}

type Scheduler = { scheduler: { runAfter: (ms: number, fn: any, args: any) => Promise<unknown> } };

export async function handlePubsub(ctx: Scheduler, req: Request, deps: PubsubDeps = {}): Promise<Response> {
  if (!(await verifyPubsubAuth(req, deps))) return new Response("unauthorized", { status: 401 });
  // From here on the caller is Google: always ack so Pub/Sub does not retry a poison message.
  try {
    const body = (await req.json()) as { message?: { data?: string; attributes?: Record<string, string> } };
    const type = body.message?.attributes?.notificationType;
    const data = body.message?.data ? JSON.parse(atob(body.message.data)) : undefined;
    if (data && (type === "ENROLLMENT" || type === "STATUS_REPORT")) {
      const device = normalizeDevice(data);
      if (device.name) await ctx.scheduler.runAfter(0, internal.mdm.sync.ingest, { provider: "amapi", device });
    } else if (data && type === "COMMAND" && typeof data.name === "string") {
      await ctx.scheduler.runAfter(0, internal.mdm.commands.onOperation, {
        operation: data.name,
        done: data.done === true,
        error: typeof data.error?.message === "string" ? data.error.message.slice(0, 300) : undefined,
      });
    }
    // USAGE_LOGS and unknown types are acknowledged and ignored.
  } catch {
    /* malformed body after valid auth: ack anyway */
  }
  return new Response("ok", { status: 200 });
}

export const mdmPubsub = httpAction((ctx, req) => handlePubsub(ctx, req));
