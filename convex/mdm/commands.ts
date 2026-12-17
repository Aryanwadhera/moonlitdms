import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { vActor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { LIMITS } from "../shared";
import { getProvider, providerName, type CommandParams, type ProviderCommandType } from "./provider";
import { vMdmCommandType } from "./schema";
import { requireConnected, safeError } from "./util";

export const CONFIRM_WINDOW_MS = 2 * 60 * 1000;
export const WIPE_RECENT_MS = 10 * 60 * 1000;

const STR = LIMITS.shortText;

type StoredParams = Record<string, unknown>;

function str(x: unknown, name: string, required = false): string | undefined {
  if (x === undefined || x === null || x === "") {
    if (required) fail("VALIDATION", `params.${name} is required`);
    return undefined;
  }
  if (typeof x !== "string" || x.length > STR) fail("VALIDATION", `params.${name} must be text up to ${STR} characters`);
  return x;
}

/** Allowlist the params per command type so nothing unexpected is stored or sent to the provider. */
export function sanitizeParams(type: Doc<"mdmCommands">["type"], raw: unknown): StoredParams | undefined {
  const p = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  if (type === "wipe") {
    const afterStatus = p.afterStatus;
    if (afterStatus !== "retired" && afterStatus !== "in_stock") fail("VALIDATION", "params.afterStatus must be retired or in_stock");
    return { afterStatus, storeClosedOrLost: p.storeClosedOrLost === true };
  }
  if (type === "start_lost_mode") {
    const out: StoredParams = {};
    for (const k of ["message", "phoneNumber", "organization"] as const) {
      const s = str(p[k], k);
      if (s) out[k] = s;
    }
    return out;
  }
  if (type === "clear_app_data") {
    const pk = p.packageNames;
    if (!Array.isArray(pk) || pk.length === 0 || pk.length > 20 || pk.some((x) => typeof x !== "string" || x.length === 0 || x.length > STR)) {
      fail("VALIDATION", "params.packageNames must be 1 to 20 package names");
    }
    return { packageNames: pk };
  }
  return undefined;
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

const effectiveStatus = (c: Doc<"mdmCommands">, now: number) =>
  c.status === "awaiting_confirm" && now > c.confirmDeadline ? ("expired" as const) : c.status;

export const request = internalMutation({
  args: {
    actor: vActor,
    args: v.object({ deviceId: v.id("devices"), type: vMdmCommandType, reason: v.string(), params: v.optional(v.any()) }),
  },
  handler: async (ctx, { actor, args }) => {
    await requireConnected(ctx);
    if (args.type === "policy_change") fail("VALIDATION", "Policy changes go through mdm.policies.update");
    const device = await ctx.db.get(args.deviceId);
    if (!device) fail("NOT_FOUND", "Device not found");
    if (device.status === "retired" || device.retiredAt !== undefined) fail("CONFLICT", "A retired device cannot be commanded");
    if (!device.mdmDeviceName || device.mdmProvider !== providerName()) fail("CONFLICT", "This device is not enrolled in MDM");
    const reason = args.reason.trim();
    if (!reason || reason.length > STR) fail("VALIDATION", `A reason (up to ${STR} characters) is required`);
    const params = sanitizeParams(args.type, args.params);
    if (args.type === "wipe") await wipeGuard(ctx, device, params);

    const now = Date.now();
    // Sweep this device's stale requests so the history shows them as expired.
    const open = await ctx.db.query("mdmCommands").withIndex("by_device", (q) => q.eq("deviceId", args.deviceId)).order("desc").take(20);
    for (const c of open) if (c.status === "awaiting_confirm" && now > c.confirmDeadline) await ctx.db.patch(c._id, { status: "expired" });

    const confirmPhrase = args.type === "wipe" ? `WIPE ${device.assetTag}` : device.assetTag;
    const confirmDeadline = now + CONFIRM_WINDOW_MS;
    const commandId = await ctx.db.insert("mdmCommands", {
      deviceId: args.deviceId,
      type: args.type,
      reason,
      params,
      requestedBySub: actor.sub,
      requestedByName: actor.name,
      requestedAt: now,
      confirmDeadline,
      status: "awaiting_confirm",
    });
    await audit(ctx, {
      actor,
      action: "mdm.command.request",
      targetType: "mdmCommand",
      targetId: commandId,
      deviceId: args.deviceId,
      meta: { type: args.type, reason, paramKeys: Object.keys(params ?? {}) },
    });
    return { commandId, confirmDeadline, confirmPhrase };
  },
});

export const confirm = internalMutation({
  args: { actor: vActor, args: v.object({ commandId: v.id("mdmCommands"), phrase: v.string() }) },
  handler: async (ctx, { actor, args }) => {
    await requireConnected(ctx);
    const c = await ctx.db.get(args.commandId);
    if (!c) fail("NOT_FOUND", "Command not found");
    if (c.requestedBySub !== actor.sub) fail("FORBIDDEN", "Only the admin who requested this command can confirm it");
    if (c.status !== "awaiting_confirm") fail("CONFLICT", `This command is ${effectiveStatus(c, Date.now())}, not awaiting confirmation`);
    if (Date.now() > c.confirmDeadline) fail("CONFLICT", "The confirmation window (2 minutes) has expired. Request the command again");
    const device = await ctx.db.get(c.deviceId);
    if (!device) fail("NOT_FOUND", "Device not found");
    const phrase = c.type === "wipe" ? `WIPE ${device.assetTag}` : device.assetTag;
    if (args.phrase !== phrase) fail("VALIDATION", "The confirmation phrase does not match");
    if (device.status === "retired" || !device.mdmDeviceName) fail("CONFLICT", "This device is no longer enrolled");
    if (c.type === "wipe") await wipeGuard(ctx, device, c.params as StoredParams | undefined);

    await ctx.db.patch(c._id, { status: "pending", confirmedAt: Date.now() });
    await audit(ctx, {
      actor,
      action: "mdm.command.confirm",
      targetType: "mdmCommand",
      targetId: c._id,
      deviceId: c.deviceId,
      meta: { type: c.type },
    });
    await ctx.scheduler.runAfter(0, internal.mdm.commands.execute, { commandId: c._id });
    return { commandId: c._id, status: "pending" as const };
  },
});

export const cancel = internalMutation({
  args: { actor: vActor, args: v.object({ commandId: v.id("mdmCommands") }) },
  handler: async (ctx, { actor, args }) => {
    await requireConnected(ctx);
    const c = await ctx.db.get(args.commandId);
    if (!c) fail("NOT_FOUND", "Command not found");
    if (c.status !== "awaiting_confirm") fail("CONFLICT", `This command is ${effectiveStatus(c, Date.now())} and cannot be cancelled`);
    await ctx.db.patch(c._id, { status: "cancelled" });
    await audit(ctx, { actor, action: "mdm.command.cancel", targetType: "mdmCommand", targetId: c._id, deviceId: c.deviceId, meta: { type: c.type } });
    return { commandId: c._id, status: "cancelled" as const };
  },
});

export const list = internalQuery({
  args: { actor: vActor, args: v.object({ deviceId: v.id("devices") }) },
  handler: async (ctx, { args }) => {
    await requireConnected(ctx);
    const now = Date.now();
    const rows = await ctx.db.query("mdmCommands").withIndex("by_device", (q) => q.eq("deviceId", args.deviceId)).order("desc").take(50);
    return {
      items: rows.map((c) => ({
        _id: c._id,
        type: c.type,
        reason: c.reason,
        params: c.params,
        status: effectiveStatus(c, now),
        requestedBySub: c.requestedBySub,
        requestedByName: c.requestedByName,
        requestedAt: c.requestedAt,
        confirmDeadline: c.confirmDeadline,
        confirmedAt: c.confirmedAt,
        doneAt: c.doneAt,
        error: c.error,
      })),
    };
  },
});

/** Cron-friendly: marks unconfirmed requests past their deadline as expired. */
export const expireStale = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("mdmCommands").withIndex("by_status", (q) => q.eq("status", "awaiting_confirm")).take(200);
    const now = Date.now();
    let n = 0;
    for (const c of rows) {
      if (now > c.confirmDeadline) {
        await ctx.db.patch(c._id, { status: "expired" });
        n += 1;
      }
    }
    return n;
  },
});

export const loadForExecute = internalQuery({
  args: { commandId: v.id("mdmCommands") },
  handler: async (ctx, a) => {
    const c = await ctx.db.get(a.commandId);
    if (!c || c.status !== "pending" || c.providerOperation) return null;
    const d = await ctx.db.get(c.deviceId);
    if (!d?.mdmDeviceName) return null;
    return { type: c.type, params: c.params as StoredParams | undefined, reason: c.reason, deviceName: d.mdmDeviceName };
  },
});

export const finish = internalMutation({
  args: { commandId: v.id("mdmCommands"), ok: v.boolean(), operation: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const c = await ctx.db.get(a.commandId);
    if (!c || c.status !== "pending") return;
    const now = Date.now();
    await ctx.db.patch(c._id, {
      status: a.ok ? "done" : "failed",
      providerOperation: a.operation,
      error: a.error,
      doneAt: now,
    });
    const meta: Record<string, unknown> = { type: c.type, ok: a.ok };
    if (a.ok && c.type === "wipe") {
      const afterStatus = (c.params as StoredParams).afterStatus as "retired" | "in_stock";
      // Remember the previous state so a later COMMAND failure (onOperation) can revert the retire/unbind.
      const before = await ctx.db.get(c.deviceId);
      if (before) {
        await ctx.db.patch(c._id, {
          params: { ...(c.params as StoredParams), prevStatus: before.status, prevMdmDeviceName: before.mdmDeviceName ?? null },
        });
      }
      // The provider device is gone after a wipe: drop the stale binding so a re-enrollment binds cleanly.
      await ctx.db.patch(c.deviceId, {
        status: afterStatus,
        mdmDeviceName: undefined,
        ...(afterStatus === "retired" ? { retiredAt: now } : {}),
        updatedAt: now,
      });
      meta.afterStatus = afterStatus;
    }
    await audit(ctx, { actor: "system", action: "mdm.command.result", targetType: "mdmCommand", targetId: c._id, deviceId: c.deviceId, meta });
  },
});

// Scheduled by confirm. Calls the provider. For AMAPI, "done" means the provider accepted the command;
// a later COMMAND Pub/Sub notification (onOperation) can still flip it to failed.
export const execute = internalAction({
  args: { commandId: v.id("mdmCommands") },
  handler: async (ctx, a) => {
    const job: { type: Doc<"mdmCommands">["type"]; params?: StoredParams; reason: string; deviceName: string } | null = await ctx.runQuery(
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
async function revertWipe(ctx: MutationCtx, c: Doc<"mdmCommands">) {
  const p = (c.params ?? {}) as StoredParams;
  const prevStatus = p.prevStatus as Doc<"devices">["status"] | undefined;
  if (!prevStatus) return;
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
