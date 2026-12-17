import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalQuery } from "./_generated/server";
import { vActor } from "./lib/actor";
import { fail } from "./lib/errors";
import { assertWithinCap } from "./lib/scan";

const DAY_MS = 24 * 60 * 60 * 1000;
const SCAN_CAP = 5000;

export const expiring = internalQuery({
  args: { actor: vActor, args: v.object({ withinDays: v.optional(v.number()) }) },
  handler: async (ctx, { args }) => {
    const days = args.withinDays ?? 30;
    if (!Number.isFinite(days) || days < 0 || days > 3650) fail("VALIDATION", "withinDays must be between 0 and 3650");
    const now = Date.now();
    const end = now + days * DAY_MS;

    const devices = new Map<Id<"devices">, { assetTag: string; name: string; retired: boolean }>();
    const item = async (deviceId: Id<"devices">, date: number, label: string) => {
      if (!devices.has(deviceId)) {
        const d = await ctx.db.get(deviceId);
        devices.set(deviceId, { assetTag: d?.assetTag ?? "", name: d?.name ?? "", retired: !d || d.status === "retired" });
      }
      const d = devices.get(deviceId)!;
      return d.retired ? null : { deviceId, assetTag: d.assetTag, name: d.name, date, label };
    };
    const compact = <T>(xs: (T | null)[]) => xs.filter((x): x is T => x !== null);

    const warranties = await ctx.db
      .query("devices")
      .withIndex("by_warranty_end", (q) => q.gte("warrantyEnd", now).lte("warrantyEnd", end))
      .take(SCAN_CAP);
    const insurance = await ctx.db
      .query("deviceInsurance")
      .withIndex("by_status_end", (q) => q.eq("status", "active").gte("endDate", now).lte("endDate", end))
      .take(SCAN_CAP);
    const plans = await ctx.db
      .query("deviceConnections")
      .withIndex("by_status_renewal", (q) => q.eq("status", "active").gte("renewalDate", now).lte("renewalDate", end))
      .take(SCAN_CAP);

    return {
      warranties: compact(
        await Promise.all(
          warranties.map((d) => item(d._id, d.warrantyEnd!, d.warrantyProvider ? `Warranty (${d.warrantyProvider})` : "Warranty")),
        ),
      ),
      insurance: compact(await Promise.all(insurance.map((i) => item(i.deviceId, i.endDate!, `Insurance (${i.insurer})`)))),
      dataPlans: compact(
        await Promise.all(plans.filter((c) => c.kind === "data_plan").map((c) => item(c.deviceId, c.renewalDate!, `Data plan renewal (${c.provider})`))),
      ),
    };
  },
});

export const summary = internalQuery({
  args: { actor: vActor, args: v.object({}) },
  handler: async (ctx) => {
    const devices = assertWithinCap(await ctx.db.query("devices").order("asc").take(SCAN_CAP + 1), SCAN_CAP);
    const byStatus: Record<string, number> = {};
    const byType: Record<string, number> = {};
    const byPurpose: Record<string, number> = {};
    const byLocationId = new Map<string, number>();
    const insured = new Set<string>(
      assertWithinCap(
        await ctx.db.query("deviceInsurance").withIndex("by_status_end", (q) => q.eq("status", "active")).take(SCAN_CAP + 1),
        SCAN_CAP,
      ).map((i) => i.deviceId),
    );
    let withoutInsurance = 0;
    const bump = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);

    for (const d of devices) {
      bump(byStatus, d.status);
      if (d.status === "retired") continue; // type, purpose, location and insurance gaps count live devices only
      bump(byType, d.type);
      bump(byPurpose, d.purpose);
      const loc = d.locationId ?? "none";
      byLocationId.set(loc, (byLocationId.get(loc) ?? 0) + 1);
      if (!insured.has(d._id)) withoutInsurance++;
    }
    const byLocation = [];
    for (const [id, count] of byLocationId) {
      const loc = id === "none" ? null : await ctx.db.get(id as Id<"deviceLocations">);
      byLocation.push({ locationId: id === "none" ? undefined : id, name: loc?.name ?? "No location", count });
    }
    return { total: devices.length, byStatus, byType, byPurpose, byLocation, withoutActiveInsurance: withoutInsurance };
  },
});
