import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { activateCatalogVersion, discardCatalogVersion } from "../agent/catalogCore";
import { applyPolicyAssign, applyPolicyProposal } from "../agent/policyCore";
import { LIVE_COMMAND_MS } from "../agent/live";
import { activeAgentFor, extendLive, revokeAgentsFor } from "../agent/util";
import { vActor, type Actor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { ADMIN_ROLES, LIMITS } from "../shared";
import {
  APPROVAL_WINDOW_MS,
  BREAK_GLASS_HOLD_MS,
  DELIVERY_TTL_MS,
  REENROLL_WINDOW_MS,
  SAFE_DELIVERY_TTL_MS,
  WIPE_RECENT_MS,
  commandLabel,
  requestPhrase,
  specOf,
  type CommandType,
  type ProviderId,
} from "./catalog";
import { getProvider, providerName, type CommandParams, type ProviderCommandType } from "./provider";
import { vCommandStatus, vMdmCommandType, type CommandStatus } from "./schema";
import { requireConnected, safeError } from "./util";

export { WIPE_RECENT_MS } from "./catalog";
export const APPROVAL_WINDOW = APPROVAL_WINDOW_MS;

const STR = LIMITS.shortText;
type StoredParams = Record<string, unknown>;
type Cmd = Doc<"mdmCommands">;

// ---------- helpers ----------

function requirePortal(actor: Actor, what: string) {
  if (actor.via !== "portal") fail("FORBIDDEN", `${what} is only available from the MyMoonlit portal`);
}

function requireAdminRole(actor: Actor) {
  if (!ADMIN_ROLES.some((r) => r === actor.role)) fail("FORBIDDEN", "Admin access required");
}

/** "awaiting_approval" past its deadline and undelivered commands past their delivery deadline read as expired at once; the cron persists it. */
export function effectiveStatus(c: Cmd, now: number): CommandStatus {
  if (c.status === "awaiting_approval" && c.approvalDeadline !== undefined && now > c.approvalDeadline) return "expired";
  if ((c.status === "pending" || c.status === "approved") && c.expiresAt !== undefined && now > c.expiresAt) return "expired";
  return c.status;
}

async function wipeGuard(ctx: QueryCtx | MutationCtx, device: Doc<"devices">, params: StoredParams | undefined) {
  if (params?.storeClosedOrLost === true || device.status === "lost") return;
  const snap = await ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", device._id)).first();
  if (snap?.lastStatusReportAt !== undefined && Date.now() - snap.lastStatusReportAt < WIPE_RECENT_MS) {
    fail(
      "CONFLICT",
      "This device reported in the last 10 minutes, so it is probably in use. Wait until the store is closed, or confirm the store is closed or the device is lost",
    );
  }
}

/** Which provider executes for this device. Throws CONFLICT when the device is not enrolled anywhere. */
async function resolveProvider(ctx: QueryCtx | MutationCtx, device: Doc<"devices">): Promise<ProviderId> {
  if (!device.mdmDeviceName || !device.mdmProvider) fail("CONFLICT", "This device is not enrolled in MDM");
  if (device.mdmProvider === "agent") {
    if (!(await activeAgentFor(ctx, device._id))) fail("CONFLICT", "This device is not enrolled in MDM");
    return "agent";
  }
  if (device.mdmProvider !== providerName()) fail("CONFLICT", "This device is not enrolled in MDM");
  await requireConnected(ctx);
  return providerName();
}

/** reenroll replaces a live agent, or reopens the window of a device whose agent was already revoked by an earlier reenroll. */
async function resolveReenroll(ctx: QueryCtx | MutationCtx, device: Doc<"devices">): Promise<ProviderId> {
  const live = device.mdmProvider === "agent" && (await activeAgentFor(ctx, device._id));
  if (!live && !(device.mdmProvider === "agent" && device.awaitingReenrollUntil !== undefined)) fail("CONFLICT", "This device is not enrolled with Moonlit Agent");
  return "agent";
}

async function resolveAppParams(ctx: QueryCtx | MutationCtx, p: StoredParams): Promise<StoredParams> {
  const appId = ctx.db.normalizeId("agentApps", p.appId as string);
  const app = appId ? await ctx.db.get(appId) : null;
  if (!app) fail("NOT_FOUND", "App is not in the Moonlit catalog");
  const versions = (await ctx.db.query("agentAppVersions").withIndex("by_app", (q) => q.eq("appId", app._id)).collect()).filter((x) => x.status === "active");
  let ver: Doc<"agentAppVersions"> | undefined;
  if (p.versionCode !== undefined) ver = versions.find((x) => x.versionCode === p.versionCode);
  else ver = versions.filter((x) => x.channel === "stable").sort((a, b) => b.versionCode - a.versionCode)[0];
  if (!ver) fail("NOT_FOUND", p.versionCode !== undefined ? "That version is not in the catalog" : "This app has no stable release. Pass versionCode");
  return { appId: app._id, versionCode: ver.versionCode, packageName: app.packageName };
}

function deliveryExpiry(tier: string, now: number) {
  return now + (tier === "safe" ? SAFE_DELIVERY_TTL_MS : DELIVERY_TTL_MS);
}

async function sweepDevice(ctx: MutationCtx, deviceId: Id<"devices">, now: number) {
  const rows = await ctx.db.query("mdmCommands").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).order("desc").take(30);
  for (const c of rows) await expireIfStale(ctx, c, now);
}

async function expireIfStale(ctx: MutationCtx, c: Cmd, now: number) {
  if (effectiveStatus(c, now) !== "expired" || c.status === "expired") return false;
  await ctx.db.patch(c._id, { status: "expired" });
  if (c.type === "catalog_publish") await discardCatalogVersion(ctx, c);
  return true;
}

const scheduleExecute = (ctx: MutationCtx, commandId: Id<"mdmCommands">) => ctx.scheduler.runAfter(0, internal.mdm.commands.execute, { commandId });

// ---------- request ----------

export const request = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      deviceId: v.id("devices"),
      type: vMdmCommandType,
      reason: v.string(),
      params: v.optional(v.any()),
      phrase: v.optional(v.string()),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    requireAdminRole(actor);
    const type = args.type as CommandType;
    const spec = specOf(type);
    if (spec.internal) fail("VALIDATION", "Policy changes go through agent.policy.propose and agent.policy.assign, and catalog changes through agent.catalog.*");
    const device = await ctx.db.get(args.deviceId);
    if (!device) fail("NOT_FOUND", "Device not found");
    if (device.status === "retired" || device.retiredAt !== undefined) fail("CONFLICT", "A retired device cannot be commanded");
    const provider = type === "reenroll" ? await resolveReenroll(ctx, device) : await resolveProvider(ctx, device);
    if (type === "reset_unlock_pin" && !(await activeAgentFor(ctx, device._id))) fail("CONFLICT", "This device has no live agent");
    if (!spec.providers.includes(provider)) fail("VALIDATION", `${type} is not supported by the ${provider} provider`);
    const reason = args.reason.trim();
    if (!reason || reason.length > STR) fail("VALIDATION", `A reason (up to ${STR} characters) is required`);

    // Who and where: protective and destructive commands come from the portal only.
    if (spec.tier === "protective" || spec.tier === "destructive") requirePortal(actor, `A ${spec.tier} command`);
    // The typed phrase. An API key (standard tier) never types one; the portal always does.
    const expected = requestPhrase(type, device.assetTag);
    const needsPhrase = expected !== undefined && !(spec.tier === "standard" && actor.via === "apikey");
    if (needsPhrase && args.phrase !== expected) {
      fail("VALIDATION", spec.phrase === "typeAndAssetTag" ? `Type "${expected}" to confirm` : "Type the device asset tag to confirm");
    }

    let params = spec.sanitize(args.params);
    if (type === "install_app" || type === "update_app") params = await resolveAppParams(ctx, params!);
    if (type === "wipe") await wipeGuard(ctx, device, params);

    const now = Date.now();
    await sweepDevice(ctx, device._id, now);
    if (spec.tier === "destructive") {
      const open = await ctx.db.query("mdmCommands").withIndex("by_device", (q) => q.eq("deviceId", device._id)).order("desc").take(30);
      if (open.some((c) => c.type === type && (c.status === "awaiting_approval" || c.status === "approved"))) {
        fail("CONFLICT", `A ${type} request is already open for this device`);
      }
    }

    const destructive = spec.tier === "destructive";
    const commandId = await ctx.db.insert("mdmCommands", {
      deviceId: device._id,
      type,
      tier: spec.tier,
      reason,
      params,
      requestedBySub: actor.sub,
      requestedByName: actor.name,
      requestedByRole: actor.role,
      requestedAt: now,
      via: actor.via,
      status: destructive ? "awaiting_approval" : "pending",
      ...(destructive ? { approvalDeadline: now + APPROVAL_WINDOW_MS } : { expiresAt: deliveryExpiry(spec.tier, now) }),
    });
    await audit(ctx, {
      actor,
      action: "mdm.command.request",
      targetType: "mdmCommand",
      targetId: commandId,
      deviceId: device._id,
      meta: { type, tier: spec.tier, provider, reason, via: actor.via ?? null, paramKeys: Object.keys(params ?? {}) }, // names only: never a PIN hash
    });
    if (!destructive && provider !== "agent") await scheduleExecute(ctx, commandId);
    // A command request keeps the agent in live mode (fast polling) for 3 minutes so the result comes back quickly.
    const liveAd = await activeAgentFor(ctx, device._id);
    if (liveAd) await extendLive(ctx, liveAd, LIVE_COMMAND_MS, now);
    return destructive
      ? { commandId, status: "awaiting_approval" as const, approvalDeadline: now + APPROVAL_WINDOW_MS }
      : { commandId, status: "pending" as const };
  },
});

// ---------- approve / reject / cancel ----------

export const approve = internalMutation({
  args: { actor: vActor, args: v.object({ commandId: v.id("mdmCommands"), phrase: v.string(), selfApproveReason: v.optional(v.string()) }) },
  handler: async (ctx, { actor, args }) => {
    requirePortal(actor, "Approving a command");
    requireAdminRole(actor);
    const c = await ctx.db.get(args.commandId);
    if (!c) fail("NOT_FOUND", "Command not found");
    const now = Date.now();
    const eff = effectiveStatus(c, now);
    if (c.status !== "awaiting_approval") fail("CONFLICT", `This command is ${eff}, not awaiting approval`);
    if (eff === "expired") fail("CONFLICT", "The approval window (60 minutes) has expired. Request the command again");

    const device = c.deviceId ? await ctx.db.get(c.deviceId) : null;
    if (c.deviceId && !device) fail("NOT_FOUND", "Device not found");
    const phrase = device ? device.assetTag : c.targetKey;
    if (!phrase || args.phrase !== phrase) fail("VALIDATION", device ? "Type the device asset tag to approve" : `Type "${phrase}" to approve`);

    const self = actor.sub === c.requestedBySub;
    let selfReason: string | undefined;
    if (self) {
      // Break-glass: only the founder-owner while no other active admin exists, with a second reason (hold: BREAK_GLASS_HOLD_MS, currently 0).
      if (c.requestedByRole !== "staff_owner" || actor.role !== "staff_owner" || actor.soleAdmin !== true) {
        fail("FORBIDDEN", "A different admin or owner must approve this request");
      }
      const waitMs = c.requestedAt + BREAK_GLASS_HOLD_MS - now;
      if (waitMs > 0) fail("FORBIDDEN", `Self-approval opens ${Math.ceil(waitMs / 60000)} minute(s) after the request`);
      selfReason = args.selfApproveReason?.trim();
      if (!selfReason || selfReason.length > STR) fail("VALIDATION", `A reason for self-approval (up to ${STR} characters) is required`);
    }

    if (device) {
      if (device.status === "retired" || device.retiredAt !== undefined || !device.mdmDeviceName) fail("CONFLICT", "This device is no longer enrolled");
      if (c.type === "wipe") await wipeGuard(ctx, device, c.params as StoredParams | undefined);
    }

    const mdmPolicy = c.type === "policy_change" && !c.deviceId && (c.params as { mdm?: boolean } | undefined)?.mdm === true;
    const isInline = c.type === "catalog_publish" || (c.type === "policy_change" && !c.deviceId && !mdmPolicy);
    const serverSide = !!device && (c.type === "reenroll" || c.type === "reset_unlock_pin");
    if (c.type === "reset_unlock_pin" && device && !(await activeAgentFor(ctx, device._id))) fail("CONFLICT", "This device has no live agent");
    await ctx.db.patch(c._id, {
      status: "approved",
      approvedBySub: actor.sub,
      approvedByName: actor.name,
      approvedAt: now,
      selfApproved: self,
      selfApproveReason: selfReason,
      expiresAt: deliveryExpiry("destructive", now),
    });
    await audit(ctx, { actor, action: "mdm.command.approve", targetType: "mdmCommand", targetId: c._id, deviceId: c.deviceId, meta: { type: c.type, self } });
    if (self) {
      await audit(ctx, {
        actor,
        action: "approval.self",
        targetType: "mdmCommand",
        targetId: c._id,
        deviceId: c.deviceId,
        meta: { type: c.type, heldMinutes: Math.floor((now - c.requestedAt) / 60000), reason: selfReason },
      });
    }

    // Commands the server completes itself.
    if (isInline) {
      if (c.type === "catalog_publish") await activateCatalogVersion(ctx, c, actor);
      else await applyPolicyProposal(ctx, c, actor);
      await ctx.db.patch(c._id, { status: "done", doneAt: now });
      return { commandId: c._id, status: "done" as const };
    }
    if (mdmPolicy) {
      // The provider patch is a network call: an action does it after approval and then finishes the command.
      await ctx.scheduler.runAfter(0, internal.mdm.policies.applyApproved, { commandId: c._id });
      return { commandId: c._id, status: "approved" as const };
    }
    if (serverSide && device) {
      await executeServerSide(ctx, c, device, now);
      return { commandId: c._id, status: "done" as const };
    }
    if (c.type === "policy_change") await applyPolicyAssign(ctx, c);
    if (device && device.mdmProvider !== "agent") await scheduleExecute(ctx, c._id);
    return { commandId: c._id, status: "approved" as const };
  },
});

// reenroll and reset_unlock_pin run here, on approval. The agent never receives them.
async function executeServerSide(ctx: MutationCtx, c: Cmd, device: Doc<"devices">, now: number) {
  if (c.type === "reenroll") {
    const revoked = await revokeAgentsFor(ctx, device._id, now); // the old agent now gets AGENT_REVOKED
    await ctx.db.patch(device._id, { awaitingReenrollUntil: now + REENROLL_WINDOW_MS, updatedAt: now });
    await ctx.db.patch(c._id, { status: "done", doneAt: now });
    await audit(ctx, {
      actor: "system",
      action: "agent.reenroll",
      targetType: "device",
      targetId: device._id,
      deviceId: device._id,
      meta: { commandId: c._id, revokedAgents: revoked, windowHours: REENROLL_WINDOW_MS / 3_600_000 },
    });
    return;
  }
  const ad = await activeAgentFor(ctx, device._id);
  const pin = ((c.params ?? {}) as { pin?: { alg: string; iterations: number; salt: string; hash: string } }).pin;
  if (!ad || !pin) fail("CONFLICT", "This device has no live agent");
  await ctx.db.patch(ad._id, { supportPin: pin, pinRev: (ad.pinRev ?? 0) + 1 }); // the agent sees a new policy version and refetches
  await ctx.db.patch(c._id, { status: "done", doneAt: now, params: { pinSet: true } }); // the hash is not kept on the command
  await audit(ctx, { actor: "system", action: "agent.pin.reset", targetType: "device", targetId: device._id, deviceId: device._id, meta: { commandId: c._id } });
}

export const reject = internalMutation({
  args: { actor: vActor, args: v.object({ commandId: v.id("mdmCommands"), reason: v.string() }) },
  handler: async (ctx, { actor, args }) => {
    requirePortal(actor, "Rejecting a command");
    requireAdminRole(actor);
    const c = await ctx.db.get(args.commandId);
    if (!c) fail("NOT_FOUND", "Command not found");
    const now = Date.now();
    const eff = effectiveStatus(c, now);
    if (c.status !== "awaiting_approval" || eff === "expired") fail("CONFLICT", `This command is ${eff}, not awaiting approval`);
    const reason = args.reason.trim();
    if (!reason || reason.length > STR) fail("VALIDATION", `A reason (up to ${STR} characters) is required`);
    await ctx.db.patch(c._id, { status: "rejected", rejectedBySub: actor.sub, rejectedByName: actor.name, rejectedAt: now, rejectReason: reason });
    if (c.type === "catalog_publish") await discardCatalogVersion(ctx, c);
    await audit(ctx, { actor, action: "mdm.command.reject", targetType: "mdmCommand", targetId: c._id, deviceId: c.deviceId, meta: { type: c.type, reason } });
    return { commandId: c._id, status: "rejected" as const };
  },
});

// The requester or any admin may cancel until the device reports `running`. A `received` command is still
// cancellable: the agent re-reads the status from its `running` ack and aborts on `cancelled` (docs/AGENT.md §5).
const CANCELLABLE = new Set(["awaiting_approval", "approved", "pending", "received"]);
export const cancel = internalMutation({
  args: { actor: vActor, args: v.object({ commandId: v.id("mdmCommands") }) },
  handler: async (ctx, { actor, args }) => {
    requireAdminRole(actor);
    const c = await ctx.db.get(args.commandId);
    if (!c) fail("NOT_FOUND", "Command not found");
    const eff = effectiveStatus(c, Date.now());
    if (eff !== c.status || !CANCELLABLE.has(c.status)) {
      fail("CONFLICT", `This command is ${eff} and cannot be cancelled`);
    }
    await ctx.db.patch(c._id, { status: "cancelled" });
    if (c.type === "catalog_publish") await discardCatalogVersion(ctx, c);
    await audit(ctx, { actor, action: "mdm.command.cancel", targetType: "mdmCommand", targetId: c._id, deviceId: c.deviceId, meta: { type: c.type } });
    return { commandId: c._id, status: "cancelled" as const };
  },
});

// ---------- reads ----------

function view(c: Cmd, now: number) {
  return {
    _id: c._id,
    deviceId: c.deviceId,
    targetKey: c.targetKey,
    type: c.type,
    label: commandLabel(c.type, c.params && typeof c.params === "object" && "packageName" in c.params && "versionName" in c.params ? (c.params as { packageName: string; versionName: string }) : undefined),
    tier: c.tier,
    reason: c.reason,
    // A policy body can be large: the list shows the policy key and the changed keys only.
    params: c.type === "policy_change" ? omitBody(c.params) : c.type === "reset_unlock_pin" ? { pinSet: true } : c.params,
    status: effectiveStatus(c, now),
    via: c.via,
    requestedBySub: c.requestedBySub,
    requestedByName: c.requestedByName,
    requestedAt: c.requestedAt,
    approvalDeadline: c.approvalDeadline,
    approvedBySub: c.approvedBySub,
    approvedByName: c.approvedByName,
    approvedAt: c.approvedAt,
    selfApproved: c.selfApproved,
    selfApproveReason: c.selfApproveReason,
    rejectedBySub: c.rejectedBySub,
    rejectedByName: c.rejectedByName,
    rejectedAt: c.rejectedAt,
    rejectReason: c.rejectReason,
    expiresAt: c.expiresAt,
    doneAt: c.doneAt,
    result: c.result,
    error: c.error,
  };
}

function omitBody(p: unknown) {
  const { body: _body, ...rest } = (p ?? {}) as Record<string, unknown>;
  return rest;
}

export const list = internalQuery({
  args: {
    actor: vActor,
    args: v.object({ deviceId: v.optional(v.id("devices")), status: v.optional(vCommandStatus), cursor: v.optional(v.string()) }),
  },
  handler: async (ctx, { args }) => {
    const now = Date.now();
    const q = args.deviceId
      ? ctx.db.query("mdmCommands").withIndex("by_device", (x) => x.eq("deviceId", args.deviceId))
      : ctx.db.query("mdmCommands").withIndex("by_requested");
    const page = await q.order("desc").paginate({ numItems: 50, cursor: args.cursor ?? null });
    let items = page.page.map((c) => view(c, now));
    if (args.status) items = items.filter((i) => i.status === args.status);
    return { items, cursor: page.isDone ? undefined : page.continueCursor };
  },
});

export const approvalsPending = internalQuery({
  args: { actor: vActor, args: v.object({}) },
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db.query("mdmCommands").withIndex("by_status", (q) => q.eq("status", "awaiting_approval")).take(200);
    const items = [];
    for (const c of rows) {
      if (effectiveStatus(c, now) !== "awaiting_approval") continue;
      const d = c.deviceId ? await ctx.db.get(c.deviceId) : null;
      items.push({
        ...view(c, now),
        device: d ? { _id: d._id, assetTag: d.assetTag, name: d.name } : undefined,
        selfApprovableAt: c.requestedAt + BREAK_GLASS_HOLD_MS, // earliest break-glass time (only when the requester is the sole admin)
      });
    }
    items.sort((a, b) => a.requestedAt - b.requestedAt);
    return { items };
  },
});

// ---------- cron ----------

/** Persists expiry for stale approval requests and for approved or pending commands the device never took. */
export const expireStale = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    let n = 0;
    for (const status of ["awaiting_approval", "approved", "pending"] as const) {
      const rows = await ctx.db.query("mdmCommands").withIndex("by_status", (q) => q.eq("status", status)).take(200);
      for (const c of rows) if (await expireIfStale(ctx, c, now)) n += 1;
    }
    return n;
  },
});

// ---------- execution through the provider (amapi, fake) ----------

export const loadForExecute = internalQuery({
  args: { commandId: v.id("mdmCommands") },
  handler: async (ctx, a) => {
    const c = await ctx.db.get(a.commandId);
    // Only approved (destructive) or pending (the rest) commands run, and only once.
    if (!c || (c.status !== "pending" && c.status !== "approved") || c.providerOperation || !c.deviceId) return null;
    const d = await ctx.db.get(c.deviceId);
    if (!d?.mdmDeviceName) return null;
    return { type: c.type, params: c.params as StoredParams | undefined, reason: c.reason, deviceName: d.mdmDeviceName };
  },
});

export const finish = internalMutation({
  args: { commandId: v.id("mdmCommands"), ok: v.boolean(), operation: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const c = await ctx.db.get(a.commandId);
    if (!c) return;
    await completeCommand(ctx, c, { ok: a.ok, operation: a.operation, error: a.error });
  },
});

/** Shared by the provider path (finish) and the agent path (ack, wipe settle). A command finishes once. */
export async function completeCommand(
  ctx: MutationCtx,
  c: Cmd,
  o: { ok: boolean; operation?: string; error?: string; result?: unknown },
) {
  if (c.status !== "pending" && c.status !== "approved" && c.status !== "received" && c.status !== "running") return;
  const now = Date.now();
  await ctx.db.patch(c._id, {
    status: o.ok ? "done" : "failed",
    providerOperation: o.operation,
    error: o.error?.slice(0, 300),
    result: o.result,
    doneAt: now,
  });
  const meta: Record<string, unknown> = { type: c.type, ok: o.ok };
  const deviceId = c.deviceId;
  if (o.ok && deviceId) {
    if (c.type === "wipe") {
      const afterStatus = (c.params as StoredParams).afterStatus as "retired" | "in_stock";
      // Remember the previous state so a later COMMAND failure (onOperation) can revert the retire/unbind.
      const before = await ctx.db.get(deviceId);
      if (before) {
        await ctx.db.patch(c._id, {
          params: { ...(c.params as StoredParams), prevStatus: before.status, prevMdmDeviceName: before.mdmDeviceName ?? null },
        });
      }
      // The provider device is gone after a wipe: drop the stale binding so a re-enrollment binds cleanly.
      await ctx.db.patch(deviceId, {
        status: afterStatus,
        mdmDeviceName: undefined,
        ...(afterStatus === "retired" ? { retiredAt: now } : {}),
        updatedAt: now,
      });
      await revokeAgentsFor(ctx, deviceId, now);
      meta.afterStatus = afterStatus;
    } else if (c.type === "release") {
      await ctx.db.patch(deviceId, { mdmProvider: undefined, mdmDeviceName: undefined, mdmPolicyKey: undefined, updatedAt: now });
      await revokeAgentsFor(ctx, deviceId, now);
    } else if (c.type === "locate") {
      const r = (o.result ?? {}) as { lat?: unknown; lng?: unknown; accuracyM?: unknown };
      if (typeof r.lat === "number" && typeof r.lng === "number" && Number.isFinite(r.lat) && Number.isFinite(r.lng)) {
        const snap = await ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).first();
        if (snap) {
          await ctx.db.patch(snap._id, {
            location: { lat: r.lat, lng: r.lng, accuracyM: typeof r.accuracyM === "number" ? r.accuracyM : undefined, at: now },
          });
        }
      }
    }
  }
  await audit(ctx, { actor: "system", action: "mdm.command.result", targetType: "mdmCommand", targetId: c._id, deviceId, meta });
}

// Scheduled when a non-agent command becomes pending or approved. For AMAPI, "done" means the provider accepted it;
// a later COMMAND Pub/Sub notification (onOperation) can still flip it to failed.
export const execute = internalAction({
  args: { commandId: v.id("mdmCommands") },
  handler: async (ctx, a) => {
    const job: { type: Cmd["type"]; params?: StoredParams; reason: string; deviceName: string } | null = await ctx.runQuery(
      internal.mdm.commands.loadForExecute,
      { commandId: a.commandId },
    );
    if (!job) return;
    try {
      const provider = getProvider();
      const r =
        job.type === "wipe"
          ? await provider.wipe({ deviceName: job.deviceName, params: { reason: job.reason } })
          : await provider.issueCommand({
              deviceName: job.deviceName,
              type: job.type as ProviderCommandType,
              params: job.params as CommandParams | undefined,
            });
      await ctx.runMutation(internal.mdm.commands.finish, { commandId: a.commandId, ok: true, operation: r.operation });
    } catch (e) {
      await ctx.runMutation(internal.mdm.commands.finish, { commandId: a.commandId, ok: false, error: safeError(e) });
    }
  },
});

// A wipe that was marked done already retired/unbound the device. If the provider later reports failure, put the
// device back as it was, unless it was changed since (status no longer afterStatus, or re-bound to something).
async function revertWipe(ctx: MutationCtx, c: Cmd) {
  const p = (c.params ?? {}) as StoredParams;
  const prevStatus = p.prevStatus as Doc<"devices">["status"] | undefined;
  if (!prevStatus || !c.deviceId) return;
  const d = await ctx.db.get(c.deviceId);
  if (!d || d.status !== p.afterStatus || d.mdmDeviceName) return;
  const prevName = typeof p.prevMdmDeviceName === "string" ? p.prevMdmDeviceName : undefined;
  const takenBy = prevName
    ? (await ctx.db.query("devices").withIndex("by_mdm_device", (q) => q.eq("mdmDeviceName", prevName)).collect()).find(
        (r) => r._id !== d._id && r.status !== "retired",
      )
    : undefined;
  const rebind = prevName && !takenBy ? prevName : undefined;
  await ctx.db.patch(d._id, {
    status: prevStatus,
    retiredAt: prevStatus === "retired" ? d.retiredAt : undefined,
    mdmDeviceName: rebind,
    updatedAt: Date.now(),
  });
  await audit(ctx, {
    actor: "system",
    action: "mdm.command.wipe.reverted",
    targetType: "mdmCommand",
    targetId: c._id,
    deviceId: c.deviceId,
    meta: { restoredStatus: prevStatus, rebound: !!rebind },
  });
}

// COMMAND Pub/Sub notification: an Operation finished (or failed) at the provider.
export const onOperation = internalMutation({
  args: { operation: v.string(), done: v.boolean(), error: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const c = await ctx.db.query("mdmCommands").withIndex("by_operation", (q) => q.eq("providerOperation", a.operation)).first();
    if (!c || (c.status !== "done" && c.status !== "pending")) return;
    if (a.error) {
      const wasDone = c.status === "done";
      await ctx.db.patch(c._id, { status: "failed", error: a.error.slice(0, 300), doneAt: Date.now() });
      if (wasDone && c.type === "wipe") await revertWipe(ctx, c);
      await audit(ctx, { actor: "system", action: "mdm.command.result", targetType: "mdmCommand", targetId: c._id, deviceId: c.deviceId, meta: { type: c.type, ok: false, source: "pubsub" } });
    } else if (a.done && c.status === "pending") {
      await ctx.db.patch(c._id, { status: "done", doneAt: Date.now() });
    }
  },
});

