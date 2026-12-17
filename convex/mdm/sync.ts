import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { DEFAULT_POLICY_KEY, kioskPackageOf } from "./policies";
import { getProvider, providerName, vNormalizedDevice, type NormalizedDevice } from "./provider";
import { connectedEnterprise, getSettings, norm, normMac, safeError } from "./util";

export type IngestResult =
  | { result: "bound" | "updated"; deviceId: Id<"devices">; identityMismatch: string[] }
  | { result: "unmatched" | "ignored"; reason?: string };

const lastSegment = (s?: string) => (s ? s.split("/").pop() : undefined);

async function nonRetiredBySerial(ctx: MutationCtx, serialNorm: string) {
  const rows = await ctx.db.query("devices").withIndex("by_serial_norm", (q) => q.eq("serialNorm", serialNorm)).collect();
  return rows.filter((d) => d.status !== "retired" && d.retiredAt === undefined);
}

async function markUnmatched(ctx: MutationCtx, provider: string, d: NormalizedDevice, reason: string): Promise<IngestResult> {
  const existing = await ctx.db.query("mdmUnmatched").withIndex("by_provider_device", (q) => q.eq("providerDeviceName", d.name)).first();
  const now = Date.now();
  if (existing) {
    if (existing.resolvedAt !== undefined) return { result: "ignored" }; // an admin already resolved or ignored it
    await ctx.db.patch(existing._id, { reason, serial: d.serial, seenAt: now });
  } else {
    await ctx.db.insert("mdmUnmatched", { provider, providerDeviceName: d.name, serial: d.serial, reason, seenAt: now });
  }
  return { result: "unmatched", reason };
}

/**
 * Binding rules (plan section 6, step 4). Order: mdmDeviceName, enrollmentTokenData.assetId, serial.
 * Never overwrites an identity field silently: differences are recorded in the snapshot's identityMismatch.
 */
export async function ingestDevice(ctx: MutationCtx, provider: string, d: NormalizedDevice): Promise<IngestResult> {
  const now = Date.now();
  const hwSerialNorm = d.serial ? norm(d.serial) : undefined;
  let device: Doc<"devices"> | null = await ctx.db.query("devices").withIndex("by_mdm_device", (q) => q.eq("mdmDeviceName", d.name)).first();
  let boundVia: "name" | "assetId" | "serial" = "name";

  if (!device && d.assetId) {
    const id = ctx.db.normalizeId("devices", d.assetId);
    const byAsset = id ? await ctx.db.get(id) : null;
    if (byAsset && byAsset.status !== "retired" && byAsset.retiredAt === undefined) {
      if (hwSerialNorm && hwSerialNorm !== byAsset.serialNorm) {
        const owner = (await nonRetiredBySerial(ctx, hwSerialNorm)).find((o) => o._id !== byAsset._id);
        if (owner) {
          return markUnmatched(ctx, provider, d, `Enrolled for ${byAsset.assetTag} but the hardware serial belongs to ${owner.assetTag}. Resolve manually`);
        }
      }
      device = byAsset;
      boundVia = "assetId";
    }
  }

  if (!device && hwSerialNorm) {
    const hits = await nonRetiredBySerial(ctx, hwSerialNorm);
    if (hits.length === 1) {
      const hit = hits[0];
      if (hit.mdmDeviceName && hit.mdmDeviceName !== d.name) {
        return markUnmatched(ctx, provider, d, `Serial matches ${hit.assetTag}, which is already bound to another MDM device`);
      }
      device = hit;
      boundVia = "serial";
    } else if (hits.length > 1) {
      return markUnmatched(ctx, provider, d, "Serial matches more than one non-retired asset");
    }
  }

  if (!device) {
    return markUnmatched(ctx, provider, d, hwSerialNorm ? "No asset has this serial number" : "Device reported no serial number and no enrollment link");
  }

  // Snapshots only ever move forward: a late notification must not replace a newer status report.
  const prior = await ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", device!._id)).first();
  const newBinding = device.mdmDeviceName !== d.name;
  const stale =
    !newBinding && prior?.lastStatusReportAt !== undefined && d.lastStatusReportAt !== undefined && d.lastStatusReportAt < prior.lastStatusReportAt;

  const patch: Partial<Doc<"devices">> = {};
  const mismatch: string[] = [];
  if (newBinding) {
    patch.mdmProvider = provider;
    patch.mdmDeviceName = d.name;
  }
  if (!device.mdmPolicyKey) patch.mdmPolicyKey = lastSegment(d.policyName) ?? DEFAULT_POLICY_KEY;

  if (hwSerialNorm && hwSerialNorm !== device.serialNorm) mismatch.push("serial");

  if (d.imei) {
    if (!device.imei) {
      const clash = (await ctx.db.query("devices").withIndex("by_imei", (q) => q.eq("imei", d.imei)).collect()).some(
        (o) => o._id !== device!._id && o.status !== "retired" && o.retiredAt === undefined,
      );
      if (clash) mismatch.push("imei");
      else patch.imei = d.imei;
    } else if (device.imei !== d.imei) mismatch.push("imei");
  }
  if (d.wifiMac) {
    if (!device.wifiMac) patch.wifiMac = d.wifiMac;
    else if (normMac(device.wifiMac) !== normMac(d.wifiMac)) mismatch.push("wifiMac");
  }

  if (Object.keys(patch).length > 0) {
    await ctx.db.patch(device._id, { ...patch, updatedAt: now });
  }

  if (newBinding) {
    await audit(ctx, {
      actor: "system",
      action: "mdm.device.bind",
      targetType: "device",
      targetId: device._id,
      deviceId: device._id,
      meta: { via: boundVia, filled: Object.keys(patch).filter((k) => k === "imei" || k === "wifiMac"), identityMismatch: mismatch },
    });
    // Resolve a pending unmatched row and consume the enrollment that produced this binding.
    const um = await ctx.db.query("mdmUnmatched").withIndex("by_provider_device", (q) => q.eq("providerDeviceName", d.name)).first();
    if (um && um.resolvedAt === undefined) await ctx.db.patch(um._id, { resolvedAt: now });
    if (boundVia === "assetId") {
      const enr = await ctx.db.query("mdmEnrollments").withIndex("by_device", (q) => q.eq("deviceId", device!._id)).order("desc").collect();
      const open = enr.find((e) => e.revokedAt === undefined && e.consumedAt === undefined);
      if (open) await ctx.db.patch(open._id, { consumedAt: now });
    }
    // A re-binding replaces any snapshot that belonged to this provider device name.
    const orphan = await ctx.db.query("mdmSnapshots").withIndex("by_provider_device", (q) => q.eq("providerDeviceName", d.name)).collect();
    for (const o of orphan) if (o.deviceId !== device._id) await ctx.db.delete(o._id);
  }

  if (stale) return { result: "updated", deviceId: device._id, identityMismatch: prior?.identityMismatch ?? [] };

  const policyKey = patch.mdmPolicyKey ?? device.mdmPolicyKey ?? DEFAULT_POLICY_KEY;
  const policy = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", policyKey)).first();
  const kioskPkg = policy ? kioskPackageOf(policy.body) : undefined;
  const appVersions: Record<string, string> = {};
  for (const a of d.apps.slice(0, 300)) if (a.versionName) appVersions[a.packageName] = a.versionName;

  const snap = {
    deviceId: device._id,
    provider,
    providerDeviceName: d.name,
    state: d.state,
    lastStatusReportAt: d.lastStatusReportAt,
    lastPolicySyncAt: d.lastPolicySyncAt,
    osVersion: d.osVersion,
    securityPatch: d.securityPatch,
    batteryPct: d.batteryPct,
    batteryAt: d.batteryAt,
    storageFreeBytes: d.storageFreeBytes,
    storageTotalBytes: d.storageTotalBytes,
    appVersions,
    kioskAppInstalled: kioskPkg ? d.apps.some((a) => a.packageName === kioskPkg) : undefined,
    policyCompliant: d.policyCompliant,
    nonCompliance: d.nonCompliance,
    hardware: { serial: d.serial, imei: d.imei, wifiMac: d.wifiMac, brand: d.brand, model: d.model },
    identityMismatch: mismatch,
    syncedAt: now,
  };
  if (prior) await ctx.db.replace(prior._id, snap);
  else await ctx.db.insert("mdmSnapshots", snap);
  return { result: newBinding ? "bound" : "updated", deviceId: device._id, identityMismatch: mismatch };
}

export const ingest = internalMutation({
  args: { provider: v.string(), device: vNormalizedDevice },
  handler: (ctx, a) => ingestDevice(ctx, a.provider, a.device),
});

export const ingestBatch = internalMutation({
  args: { provider: v.string(), devices: v.array(vNormalizedDevice) },
  handler: async (ctx, a) => {
    const counts = { bound: 0, updated: 0, unmatched: 0, ignored: 0 };
    for (const d of a.devices) counts[(await ingestDevice(ctx, a.provider, d)).result] += 1;
    return counts;
  },
});

export const reconcileState = internalQuery({
  args: {},
  handler: async (ctx) => {
    const s = await getSettings(ctx);
    return { enterpriseName: connectedEnterprise(s) };
  },
});

export const recordReconcile = internalMutation({
  args: { error: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const s = await getSettings(ctx);
    if (!s) return;
    await ctx.db.patch(s._id, { lastReconcileAt: Date.now(), lastReconcileError: a.error });
  },
});

/** List every device at the provider (paged) and ingest it. No-op when the provider is not connected. */
export const reconcile = internalAction({
  args: {},
  handler: async (ctx): Promise<{ skipped: boolean; seen: number }> => {
    const { enterpriseName }: { enterpriseName?: string } = await ctx.runQuery(internal.mdm.sync.reconcileState, {});
    if (!enterpriseName) return { skipped: true, seen: 0 };
    const provider = getProvider();
    let seen = 0;
    try {
      let pageToken: string | undefined;
      do {
        const page = await provider.listDevices({ enterpriseName, pageToken });
        for (let i = 0; i < page.devices.length; i += 25) {
          await ctx.runMutation(internal.mdm.sync.ingestBatch, { provider: provider.name, devices: page.devices.slice(i, i + 25) });
        }
        seen += page.devices.length;
        pageToken = page.nextPageToken;
      } while (pageToken);
      await ctx.runMutation(internal.mdm.sync.recordReconcile, {});
    } catch (e) {
      await ctx.runMutation(internal.mdm.sync.recordReconcile, { error: safeError(e) });
    }
    return { skipped: false, seen };
  },
});

/** Fetch one device from the provider and ingest it (used after an admin resolves an unmatched device). */
export const refreshOne = internalAction({
  args: { deviceName: v.string() },
  handler: async (ctx, a) => {
    const provider = getProvider();
    const d = await provider.getDevice({ deviceName: a.deviceName });
    if (d) await ctx.runMutation(internal.mdm.sync.ingest, { provider: providerName(), device: d });
  },
});
