import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { vActor, type Actor } from "./lib/actor";
import { audit } from "./lib/audit";
import { b64url, hmacHexWithEnv, timingSafeEqual, toHex } from "./lib/crypto";
import { fail } from "./lib/errors";
import { COMMAND_CATALOG, specOf } from "./mdm/catalog";
import { LIMITS } from "./shared";

// API keys for automation (docs/AGENT.md section 6). Never protective or destructive, never reveals, files or approvals.

export const API_KEY_SCOPES = ["devices:read", "telemetry:read", "inventory:write", "commands:safe", "commands:standard"] as const;
export const RATE_LIMIT_PER_MINUTE = 120;
export const KEY_RE = /^mdk_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;

/** The /api/v1/ext allowlist: op -> the scope it needs. agent.command.issue is decided by the command's tier instead. */
const EXT_OP_SCOPES: Record<string, (typeof API_KEY_SCOPES)[number]> = {
  "devices.list": "devices:read",
  "devices.get": "devices:read",
  "reports.summary": "devices:read",
  "reports.expiring": "devices:read",
  "mdm.snapshot.get": "telemetry:read",
  "mdm.live.start": "commands:safe",
  "devices.create": "inventory:write",
  "devices.update": "inventory:write",
};

export function authorizeExt(op: string, cmdType: string | undefined, scopes: readonly string[]): { allowed: true } | { allowed: false; reason: string } {
  if (op === "agent.command.issue") {
    const spec = cmdType && Object.hasOwn(COMMAND_LOOKUP, cmdType) ? specOf(cmdType) : undefined;
    if (!spec || spec.internal) return { allowed: false, reason: "Unknown command type" };
    if (spec.tier === "safe") return scopes.includes("commands:safe") ? { allowed: true } : { allowed: false, reason: "Missing scope commands:safe" };
    if (spec.tier === "standard") return scopes.includes("commands:standard") ? { allowed: true } : { allowed: false, reason: "Missing scope commands:standard" };
    return { allowed: false, reason: "Protective and destructive commands are never available through an API key" };
  }
  const scope = Object.hasOwn(EXT_OP_SCOPES, op) ? EXT_OP_SCOPES[op] : undefined;
  if (!scope) return { allowed: false, reason: "This operation is not available through an API key" };
  return scopes.includes(scope) ? { allowed: true } : { allowed: false, reason: `Missing scope ${scope}` };
}
/** The only device fields an API key with inventory:write may patch. Never status, identity (serial, IMEIs, MACs), or mdm* / passport* links. */
export const EXT_DEVICE_PATCH_FIELDS = new Set([
  "name",
  "make",
  "model",
  "locationId",
  "assigneeSub",
  "assigneeName",
  "assigneeTeam",
  "clientId",
  "clientName",
  "purpose",
  "purposeNote",
  "notes",
  "purchaseDate",
  "vendor",
  "priceCents",
  "currency",
  "orderRef",
  "warrantyEnd",
  "warrantyProvider",
  "warrantyNotes",
]);

/**
 * Field limits for devices.create / devices.update through an API key (ext.ts calls this before dispatch).
 * Returns the args to dispatch: create is forced to status "in_stock". Anything outside the allowlist is FORBIDDEN.
 */
export function restrictExtDeviceArgs(op: string, args: Record<string, unknown>): Record<string, unknown> {
  if (op === "devices.create") {
    for (const k of Object.keys(args)) if (/^(mdm|passport)/i.test(k) || k === "retiredAt") fail("FORBIDDEN", `${k} cannot be set through an API key`);
    return { ...args, status: "in_stock" };
  }
  if (op === "devices.update") {
    const patch = args.patch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return args; // the validator reports the shape
    for (const k of Object.keys(patch)) {
      if (!EXT_DEVICE_PATCH_FIELDS.has(k)) fail("FORBIDDEN", `${k} cannot be changed through an API key`);
    }
    return args;
  }
  return args;
}
// specOf indexes a plain object; this guards prototype keys like "constructor".
const COMMAND_LOOKUP = COMMAND_CATALOG as Record<string, unknown>;

function requirePortal(actor: Actor) {
  if (actor.via !== "portal") fail("FORBIDDEN", "API keys are managed from the MyMoonlit portal only");
}

const randomHex = (n: number) => toHex(crypto.getRandomValues(new Uint8Array(n)));

export const create = internalMutation({
  args: { actor: vActor, args: v.object({ name: v.string(), scopes: v.array(v.string()), expiresAt: v.optional(v.number()) }) },
  handler: async (ctx, { actor, args }) => {
    requirePortal(actor);
    const name = args.name.trim();
    if (!name || name.length > LIMITS.shortText) fail("VALIDATION", `A name (up to ${LIMITS.shortText} characters) is required`);
    const scopes = [...new Set(args.scopes)];
    if (scopes.length === 0 || scopes.some((s) => !(API_KEY_SCOPES as readonly string[]).includes(s))) {
      fail("VALIDATION", `scopes must be a non-empty subset of ${API_KEY_SCOPES.join(", ")}`);
    }
    const now = Date.now();
    if (args.expiresAt !== undefined && (!Number.isFinite(args.expiresAt) || args.expiresAt <= now)) fail("VALIDATION", "expiresAt must be in the future");
    let prefix = randomHex(4);
    while (await ctx.db.query("apiKeys").withIndex("by_prefix", (q) => q.eq("prefix", prefix)).first()) prefix = randomHex(4);
    const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const keyId = await ctx.db.insert("apiKeys", {
      name,
      prefix,
      secretHmac: await hmacHexWithEnv("DMS_APIKEY_HMAC_KEY", secret),
      scopes,
      createdBySub: actor.sub,
      createdAt: now,
      expiresAt: args.expiresAt,
    });
    await audit(ctx, { actor, action: "apikey.create", targetType: "apiKey", targetId: keyId, meta: { name, prefix, scopes, expiresAt: args.expiresAt ?? null } });
    return { keyId, prefix, key: `mdk_${prefix}_${secret}`, scopes, expiresAt: args.expiresAt };
  },
});

export const list = internalQuery({
  args: { actor: vActor, args: v.object({}) },
  handler: async (ctx) => {
    const rows = await ctx.db.query("apiKeys").order("desc").take(200);
    return {
      items: rows.map((k) => ({
        _id: k._id,
        name: k.name,
        prefix: k.prefix,
        scopes: k.scopes,
        createdBySub: k.createdBySub,
        createdAt: k.createdAt,
        expiresAt: k.expiresAt,
        revokedAt: k.revokedAt,
        lastUsedAt: k.lastUsedAt,
      })),
    };
  },
});

export const revoke = internalMutation({
  args: { actor: vActor, args: v.object({ keyId: v.id("apiKeys") }) },
  handler: async (ctx, { actor, args }) => {
    requirePortal(actor);
    const k = await ctx.db.get(args.keyId);
    if (!k) fail("NOT_FOUND", "API key not found");
    if (k.revokedAt === undefined) {
      await ctx.db.patch(k._id, { revokedAt: Date.now() });
      await audit(ctx, { actor, action: "apikey.revoke", targetType: "apiKey", targetId: k._id, meta: { name: k.name, prefix: k.prefix } });
    }
    return { ok: true };
  },
});

export type AuthResult =
  | { ok: false; code: "UNAUTHENTICATED" | "RATE_LIMITED" }
  | { ok: true; allowed: boolean; reason?: string; keyName: string };

// One call per request: verify the key, enforce 120 requests per minute (fixed window), record lastUsedAt, decide the scope
// and audit the call as `apikey:<prefix>`. A denied call still counts towards the rate limit.
export const authenticate = internalMutation({
  args: { prefix: v.string(), secretHmac: v.string(), op: v.string(), cmdType: v.optional(v.string()) },
  handler: async (ctx, a): Promise<AuthResult> => {
    const key = await ctx.db.query("apiKeys").withIndex("by_prefix", (q) => q.eq("prefix", a.prefix)).first();
    const now = Date.now();
    if (!key || !timingSafeEqual(key.secretHmac, a.secretHmac)) return { ok: false, code: "UNAUTHENTICATED" };
    if (key.revokedAt !== undefined || (key.expiresAt !== undefined && now >= key.expiresAt)) return { ok: false, code: "UNAUTHENTICATED" };

    const windowStart = Math.floor(now / 60_000) * 60_000;
    const row = await ctx.db.query("apiKeyRates").withIndex("by_key_window", (q) => q.eq("keyId", key._id).eq("windowStart", windowStart)).first();
    if (row && row.count >= RATE_LIMIT_PER_MINUTE) return { ok: false, code: "RATE_LIMITED" };
    if (row) await ctx.db.patch(row._id, { count: row.count + 1 });
    else await ctx.db.insert("apiKeyRates", { keyId: key._id, windowStart, count: 1 });

    await ctx.db.patch(key._id, { lastUsedAt: now });
    const decision = authorizeExt(a.op, a.cmdType, key.scopes);
    await audit(ctx, {
      actor: { sub: `apikey:${key.prefix}`, name: key.name },
      action: "apikey.call",
      targetType: "apiKey",
      targetId: key._id,
      meta: { op: a.op.slice(0, 80), allowed: decision.allowed, ...(a.cmdType ? { type: a.cmdType.slice(0, 40) } : {}) },
    });
    return decision.allowed ? { ok: true, allowed: true, keyName: key.name } : { ok: true, allowed: false, reason: decision.reason, keyName: key.name };
  },
});
