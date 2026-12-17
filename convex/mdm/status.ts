import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, internalQuery } from "../_generated/server";
import { vActor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { providerName } from "./provider";
import { kioskRunning } from "../agent/core";
import { connectedEnterprise, getSettings, requireConnected } from "./util";
import { processEnv } from "./env";

const DAY = 24 * 60 * 60 * 1000;

/** AMAPI service-account JSON keys carry no creation date, so the age comes from the optional AMAPI_KEY_CREATED_AT (ISO date). */
export function keyAgeDays(createdAt: string | undefined, now: number): number | undefined {
  if (!createdAt) return undefined;
  const t = Date.parse(createdAt);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / DAY)) : undefined;
}

export const status = internalQuery({
  args: { actor: vActor, args: v.object({}) },
  handler: async (ctx) => {
    const s = await getSettings(ctx);
    const enterpriseName = connectedEnterprise(s);
    return {
      provider: providerName(),
      connected: enterpriseName !== undefined,
      enterpriseName: s?.enterpriseName,
      lastReconcileAt: s?.lastReconcileAt,
      lastReconcileError: s?.lastReconcileError,
      keyAgeDays: keyAgeDays(processEnv().AMAPI_KEY_CREATED_AT, Date.now()),
    };
  },
});

export const snapshotGet = internalQuery({
  args: { actor: vActor, args: v.object({ deviceId: v.id("devices") }) },
  handler: async (ctx, { args }) => {
    const device = await ctx.db.get(args.deviceId);
    // Agent devices need no MDM connection (the agent has no cloud tenant).
    if (device?.mdmProvider !== "agent") await requireConnected(ctx);
    if (!device) fail("NOT_FOUND", "Device not found");
    const snap = await ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", args.deviceId)).first();
    return snap ? { ...snap, snapshotId: snap._id, kioskRunning: kioskRunning(snap, Date.now()) } : null;
  },
});

export const unmatchedList = internalQuery({
  args: { actor: vActor, args: v.object({}) },
  handler: async (ctx) => {
    const rows = await ctx.db.query("mdmUnmatched").collect();
    return {
      items: rows
        .filter((r) => r.resolvedAt === undefined)
        .sort((a, b) => b.seenAt - a.seenAt)
        .map((r) => ({ _id: r._id, provider: r.provider, providerDeviceName: r.providerDeviceName, serial: r.serial, reason: r.reason, seenAt: r.seenAt })),
    };
  },
});

export const unmatchedResolve = internalMutation({
  args: { actor: vActor, args: v.object({ id: v.id("mdmUnmatched"), deviceId: v.union(v.id("devices"), v.literal("ignore")) }) },
  handler: async (ctx, { actor, args }) => {
    const row = await ctx.db.get(args.id);
    if (!row) fail("NOT_FOUND", "Unmatched device not found");
    if (row.provider !== "agent" || args.deviceId !== "ignore") {
      if (row.provider === "agent") {
        fail("CONFLICT", "An agent registration cannot be bound by hand. Fix the conflict (retire or correct the other asset), then enroll again with a new QR");
      }
      await requireConnected(ctx);
    }
    if (row.resolvedAt !== undefined) fail("CONFLICT", "Already resolved");
    const now = Date.now();
    if (args.deviceId === "ignore") {
      await ctx.db.patch(row._id, { resolvedAt: now });
      await audit(ctx, { actor, action: "mdm.unmatched.ignore", targetType: "mdmUnmatched", targetId: row._id });
      return { resolved: "ignored" as const };
    }
    const device = await ctx.db.get(args.deviceId);
    if (!device) fail("NOT_FOUND", "Device not found");
    if (device.status === "retired" || device.retiredAt !== undefined) fail("CONFLICT", "A retired device cannot be bound");
    if (device.mdmDeviceName && device.mdmDeviceName !== row.providerDeviceName) fail("CONFLICT", "That asset is already bound to another MDM device");
    await ctx.db.patch(device._id, { mdmProvider: row.provider, mdmDeviceName: row.providerDeviceName, updatedAt: now });
    await ctx.db.patch(row._id, { resolvedAt: now });
    await audit(ctx, {
      actor,
      action: "mdm.unmatched.resolve",
      targetType: "mdmUnmatched",
      targetId: row._id,
      deviceId: device._id,
      meta: { providerDeviceName: row.providerDeviceName },
    });
    // Pull the first snapshot straight away (any identity differences show up as identityMismatch).
    await ctx.scheduler.runAfter(0, internal.mdm.sync.refreshOne, { deviceName: row.providerDeviceName });
    return { resolved: "bound" as const, deviceId: device._id };
  },
});
