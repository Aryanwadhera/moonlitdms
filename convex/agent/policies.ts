import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { vActor, type Actor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { APPROVAL_WINDOW_MS } from "../mdm/catalog";
import { changedTopLevelKeys } from "../mdm/policies";
import { LIMITS } from "../shared";
import { assertKioskFallbackUrl, stripPin } from "./pin";
import { activeAgentFor, ensureAgentPolicySeeded } from "./util";

const KEYS = new Set([
  "kiosk",
  "requiredApps",
  "restrictions",
  "keyguardDisabled",
  "statusBarDisabled",
  "stayOnWhilePluggedIn",
  "systemUpdate",
  "reportLocation",
  "heartbeatSeconds",
  "pollSeconds",
  "apps",
  "moonlitWallpaper",
]);

const PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
export const MAX_ALLOWED_APPS = 100;

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const intIn = (x: unknown, lo: number, hi: number) => typeof x === "number" && Number.isInteger(x) && x >= lo && x <= hi;

/** Structural check of an agent policy (docs/AGENT.md section 7). Unknown top-level keys are refused. */
export function validatePolicyBody(body: unknown): Record<string, unknown> {
  if (!isObj(body)) return fail("VALIDATION", "Policy body must be a JSON object");
  if (JSON.stringify(body).length > 64 * 1024) fail("VALIDATION", "Policy body is too large");
  if ("adminUnlockPinHash" in body) fail("VALIDATION", "The support PIN is per device and is not part of a policy. Use reset_unlock_pin");
  for (const k of Object.keys(body)) if (!KEYS.has(k)) fail("VALIDATION", `Unknown policy field: ${k}`);
  const b = body;
  if (b.kiosk !== undefined) {
    if (!isObj(b.kiosk) || typeof b.kiosk.mode !== "string" || (b.kiosk.package !== undefined && typeof b.kiosk.package !== "string")) {
      fail("VALIDATION", "kiosk must be an object with a mode and an optional package");
    }
    if (b.kiosk.fallbackUrl !== undefined) assertKioskFallbackUrl(b.kiosk.fallbackUrl);
  }
  if (b.requiredApps !== undefined) {
    if (!Array.isArray(b.requiredApps) || b.requiredApps.length > 50 || b.requiredApps.some((a) => !isObj(a) || typeof a.appId !== "string" || !intIn(a.minVersionCode, 0, 2 ** 31 - 1))) {
      fail("VALIDATION", "requiredApps must be a list of { appId, minVersionCode }");
    }
  }
  if (b.restrictions !== undefined && (!Array.isArray(b.restrictions) || b.restrictions.length > 60 || b.restrictions.some((r) => typeof r !== "string" || r.length > 60))) {
    fail("VALIDATION", "restrictions must be a list of restriction names");
  }
  if (b.apps !== undefined) {
    const a = b.apps;
    if (!isObj(a)) return fail("VALIDATION", "apps must be an object with a mode");
    for (const k of Object.keys(a)) if (k !== "mode" && k !== "allow" && k !== "removeUnlisted") fail("VALIDATION", `Unknown apps field: ${k}`);
    if (a.mode !== "allowlist" && a.mode !== "open") fail("VALIDATION", 'apps.mode must be "allowlist" or "open"');
    if (a.allow !== undefined) {
      if (!Array.isArray(a.allow) || a.allow.length > MAX_ALLOWED_APPS) fail("VALIDATION", `apps.allow must be a list of at most ${MAX_ALLOWED_APPS} package names`);
      if (a.allow.some((p) => typeof p !== "string" || p.length > 200 || !PACKAGE_RE.test(p))) fail("VALIDATION", "apps.allow must contain valid Android package names");
    }
    if (a.removeUnlisted !== undefined && typeof a.removeUnlisted !== "boolean") fail("VALIDATION", "apps.removeUnlisted must be true or false");
  }
  for (const k of ["keyguardDisabled", "statusBarDisabled", "stayOnWhilePluggedIn", "reportLocation", "moonlitWallpaper"]) {
    if (b[k] !== undefined && typeof b[k] !== "boolean") fail("VALIDATION", `${k} must be true or false`);
  }
  if (b.heartbeatSeconds !== undefined && !intIn(b.heartbeatSeconds, 15, 3600)) fail("VALIDATION", "heartbeatSeconds must be 15 to 3600");
  if (b.pollSeconds !== undefined && !intIn(b.pollSeconds, 5, 600)) fail("VALIDATION", "pollSeconds must be 5 to 600");
  if (b.systemUpdate !== undefined && (!isObj(b.systemUpdate) || typeof b.systemUpdate.type !== "string")) fail("VALIDATION", "systemUpdate must be an object with a type");
  return b;
}

const view = (p: { key: string; displayName: string; body: unknown; version: number; updatedBySub: string; updatedAt: number }) => ({
  key: p.key,
  displayName: p.displayName,
  body: stripPin(p.body),
  version: p.version,
  updatedBySub: p.updatedBySub,
  updatedAt: p.updatedAt,
});

export const list = internalMutation({
  args: { actor: vActor, args: v.object({}) },
  handler: async (ctx) => {
    await ensureAgentPolicySeeded(ctx); // mutation: seeds the default on first use
    return { items: (await ctx.db.query("agentPolicies").collect()).map(view) };
  },
});

export const get = internalMutation({
  args: { actor: vActor, args: v.object({ key: v.string() }) },
  handler: async (ctx, { args }) => {
    await ensureAgentPolicySeeded(ctx);
    const p = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", args.key)).first();
    if (!p) fail("NOT_FOUND", "Policy not found");
    return view(p);
  },
});

function requirePortal(actor: Actor) {
  if (actor.via !== "portal") fail("FORBIDDEN", "A destructive request is only available from the MyMoonlit portal");
}

// A policy change is destructive: it waits for a second admin (or the break-glass path). Approval bumps the version.
export const propose = internalMutation({
  args: { actor: vActor, args: v.object({ key: v.string(), body: v.any(), reason: v.string() }) },
  handler: async (ctx, { actor, args }) => {
    requirePortal(actor);
    const key = args.key.trim();
    if (!key || key.length > LIMITS.shortText) fail("VALIDATION", "A policy key is required");
    const reason = args.reason.trim();
    if (!reason || reason.length > LIMITS.shortText) fail("VALIDATION", `A reason (up to ${LIMITS.shortText} characters) is required`);
    const body = validatePolicyBody(args.body);
    await ensureAgentPolicySeeded(ctx);
    const cur = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", key)).first();
    const changedKeys = changedTopLevelKeys(stripPin(cur?.body), body);
    if (cur && changedKeys.length === 0) fail("VALIDATION", "The policy body has no changes");
    const now = Date.now();
    const open = await ctx.db.query("mdmCommands").withIndex("by_status", (q) => q.eq("status", "awaiting_approval")).take(200);
    if (open.some((c) => c.type === "policy_change" && !c.deviceId && !(c.params as { mdm?: boolean } | undefined)?.mdm && c.targetKey === key && c.approvalDeadline! >= now)) {
      fail("CONFLICT", "A change to this policy is already awaiting approval");
    }
    const approvalDeadline = now + APPROVAL_WINDOW_MS;
    const commandId = await ctx.db.insert("mdmCommands", {
      type: "policy_change",
      tier: "destructive",
      targetKey: key,
      reason,
      params: { policyKey: key, body, baseVersion: cur?.version ?? 0, changedKeys },
      requestedBySub: actor.sub,
      requestedByName: actor.name,
      requestedByRole: actor.role,
      requestedAt: now,
      via: actor.via,
      status: "awaiting_approval",
      approvalDeadline,
    });
    await audit(ctx, {
      actor,
      action: "mdm.command.request",
      targetType: "mdmCommand",
      targetId: commandId,
      meta: { type: "policy_change", tier: "destructive", policyKey: key, changedKeys, reason, new: !cur },
    });
    return { commandId, status: "awaiting_approval" as const, approvalDeadline };
  },
});

// A device is "fresh" for 30 minutes after its agent registered, as long as no policy was ever assigned to it. Decided on the
// server from its own records, never from what the device reports (policyVersionApplied).
export const FRESH_WINDOW_MS = 30 * 60 * 1000;

// Assigning an existing, unchanged policy: standard while the device is fresh, destructive otherwise.
export const assign = internalMutation({
  args: { actor: vActor, args: v.object({ deviceId: v.id("devices"), key: v.string() }) },
  handler: async (ctx, { actor, args }) => {
    await ensureAgentPolicySeeded(ctx);
    const device = await ctx.db.get(args.deviceId);
    if (!device) fail("NOT_FOUND", "Device not found");
    if (device.status === "retired" || device.retiredAt !== undefined) fail("CONFLICT", "A retired device cannot be changed");
    const ad = await activeAgentFor(ctx, device._id);
    if (!ad || device.mdmProvider !== "agent") fail("CONFLICT", "This device is not enrolled with Moonlit Agent");
    const policy = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", args.key)).first();
    if (!policy) fail("NOT_FOUND", "Policy not found");
    if (ad.policyKey === args.key) fail("CONFLICT", "This device already uses that policy");
    const now = Date.now();
    const fresh = ad.policyAssignedAt === undefined && now - ad.registeredAt < FRESH_WINDOW_MS;
    if (fresh) {
      await ctx.db.patch(ad._id, { policyKey: args.key, policyAssignedAt: now });
      await ctx.db.patch(device._id, { mdmPolicyKey: args.key, updatedAt: now });
      await audit(ctx, { actor, action: "agent.policy.assign", targetType: "device", targetId: device._id, deviceId: device._id, meta: { policyKey: args.key, tier: "standard" } });
      return { status: "done" as const, policyKey: args.key };
    }
    requirePortal(actor);
    const approvalDeadline = now + APPROVAL_WINDOW_MS;
    const commandId = await ctx.db.insert("mdmCommands", {
      deviceId: device._id,
      type: "policy_change",
      tier: "destructive",
      reason: `Assign policy ${args.key}`,
      params: { policyKey: args.key, assign: true },
      requestedBySub: actor.sub,
      requestedByName: actor.name,
      requestedByRole: actor.role,
      requestedAt: now,
      via: actor.via,
      status: "awaiting_approval",
      approvalDeadline,
    });
    await audit(ctx, {
      actor,
      action: "mdm.command.request",
      targetType: "mdmCommand",
      targetId: commandId,
      deviceId: device._id,
      meta: { type: "policy_change", tier: "destructive", policyKey: args.key, assign: true },
    });
    return { commandId, status: "awaiting_approval" as const, approvalDeadline };
  },
});
