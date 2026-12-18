import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import { sha256Hex } from "../lib/crypto";
import { fail } from "../lib/errors";
import { errorResponse, jsonResponse } from "../lib/http";
import { checkPublicJwk, verifyAgent } from "./auth";
import { normalizeTelemetry } from "./telemetry";

// Device endpoints (docs/AGENT.md section 5). All JSON, no-store, no CORS. Every response carries serverTime.
const MAX_BODY = 256 * 1024;

const ok = (body: Record<string, unknown>) => jsonResponse(200, { ...body, serverTime: Date.now() });

async function failure(e: unknown, op: string) {
  const r = errorResponse(e, op);
  const j = (await r.json()) as Record<string, unknown>;
  return jsonResponse(r.status, { ...j, serverTime: Date.now() });
}

const obj = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});

function parseJson(raw: string): Record<string, unknown> {
  if (raw === "") return {};
  try {
    const x = JSON.parse(raw);
    if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error();
    return x as Record<string, unknown>;
  } catch {
    return fail("BAD_REQUEST", "Body must be a JSON object");
  }
}

const text = (x: unknown, max: number): string | undefined => (typeof x === "string" && x.length > 0 ? x.slice(0, max) : undefined);

export const registerHttp = httpAction(async (ctx, request) => {
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) fail("VALIDATION", "Body is too large");
    const b = parseJson(raw);
    const token = text(b.enrollToken, 200);
    if (!token) fail("UNAUTHENTICATED", "This enrollment token is invalid, used or expired");
    const { jwk, thumbprint } = await checkPublicJwk(b.publicKeyJwk);
    const h = obj(b.hardware);
    const sdk = typeof h.sdk === "number" && Number.isFinite(h.sdk) ? h.sdk : undefined;
    const r = await ctx.runMutation(internal.agent.core.register, {
      tokenHash: await sha256Hex(token!),
      publicKeyJwk: jwk,
      thumbprint,
      agentVersion: text(b.agentVersion, 60),
      hardware: {
        serial: text(h.serial, 100),
        imei: text(h.imei, 40),
        imei2: text(h.imei2, 40),
        wifiMac: text(h.wifiMac, 40),
        brand: text(h.brand, 100),
        manufacturer: text(h.manufacturer, 100),
        model: text(h.model, 100),
        androidVersion: text(h.androidVersion, 30),
        sdk,
        securityPatch: text(h.securityPatch, 30),
      },
    });
    if (!r.ok) return fail(r.code, r.message);
    const { ok: _ok, ...body } = r;
    return ok(body);
  } catch (e) {
    return failure(e, "agent.register");
  }
});

export const heartbeatHttp = httpAction(async (ctx, request) => {
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) fail("VALIDATION", "Body is too large");
    const id = await verifyAgent(ctx, request, raw);
    const b = parseJson(raw);
    const r = await ctx.runMutation(internal.agent.core.heartbeat, { agentDeviceId: id, telemetry: normalizeTelemetry(b.telemetry) });
    return ok(r);
  } catch (e) {
    return failure(e, "agent.heartbeat");
  }
});

export const commandsHttp = httpAction(async (ctx, request) => {
  try {
    const id = await verifyAgent(ctx, request, await request.text());
    return ok(await ctx.runQuery(internal.agent.core.commandsFor, { agentDeviceId: id }));
  } catch (e) {
    return failure(e, "agent.commands");
  }
});

export const ackHttp = httpAction(async (ctx, request) => {
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) fail("VALIDATION", "Body is too large");
    const id = await verifyAgent(ctx, request, raw);
    const b = parseJson(raw);
    const status = b.status;
    if (typeof b.id !== "string" || (status !== "received" && status !== "running" && status !== "done" && status !== "failed")) {
      return fail("VALIDATION", "id and a valid status are required");
    }
    const r = await ctx.runMutation(internal.agent.core.ack, {
      agentDeviceId: id,
      id: b.id,
      status,
      result: b.result,
      error: typeof b.error === "string" ? b.error : undefined,
    });
    return ok(r);
  } catch (e) {
    return failure(e, "agent.ack");
  }
});

export const policyHttp = httpAction(async (ctx, request) => {
  try {
    const id = await verifyAgent(ctx, request, await request.text());
    return ok(await ctx.runQuery(internal.agent.core.policyFor, { agentDeviceId: id }));
  } catch (e) {
    return failure(e, "agent.policy");
  }
});

export const helpHttp = httpAction(async (ctx, request) => {
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) fail("VALIDATION", "Body is too large");
    const id = await verifyAgent(ctx, request, raw);
    const b = parseJson(raw);
    const r = await ctx.runMutation(internal.agent.help.create, {
      agentDeviceId: id,
      category: b.category,
      message: b.message,
      contactName: b.contactName,
      contactPhone: b.contactPhone,
    });
    return ok(r);
  } catch (e) {
    return failure(e, "agent.help");
  }
});

export const deviceInfoHttp = httpAction(async (ctx, request) => {
  try {
    const id = await verifyAgent(ctx, request, await request.text());
    return ok(await ctx.runMutation(internal.agent.core.deviceInfoFor, { agentDeviceId: id }));
  } catch (e) {
    return failure(e, "agent.deviceInfo");
  }
});

// GET /agent/v1/apps/{appId}/{versionCode}
export const appsHttp = httpAction(async (ctx, request) => {
  try {
    const id = await verifyAgent(ctx, request, await request.text());
    const m = /^\/agent\/v1\/apps\/([^/]+)\/(\d{1,9})\/?$/.exec(new URL(request.url).pathname);
    if (!m) return fail("NOT_FOUND", "That app version is not in the catalog");
    return ok(await ctx.runQuery(internal.agent.core.appFor, { agentDeviceId: id, appId: decodeURIComponent(m[1]), versionCode: Number(m[2]) }));
  } catch (e) {
    return failure(e, "agent.apps");
  }
});
