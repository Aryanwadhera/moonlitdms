import { v } from "convex/values";
import { internalMutation, internalQuery } from "../_generated/server";
import { ADMIN_ROLES, LIMITS } from "../shared";
import { vActor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { liveAgent } from "./core";

// "Contact Moonlit" (docs/AGENT.md section 5): help requests sent from the tablet, handled in MyMoonlit.
export const HELP_CATEGORIES = ["device", "app", "network", "other"] as const;
export const HELP_RATE_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
const MAX_MESSAGE = 500;
const MAX_NAME = 80;
const MAX_PHONE = 40;

function optText(x: unknown, max: number, what: string): string | undefined {
  if (x === undefined || x === null) return undefined;
  if (typeof x !== "string") return fail("VALIDATION", `${what} must be text`);
  const t = x.trim();
  if (t.length > max) fail("VALIDATION", `${what} is too long (max ${max} characters)`);
  return t === "" ? undefined : t;
}

/** POST /agent/v1/help. The caller (http.ts) has already verified the device JWT. */
export const create = internalMutation({
  args: {
    agentDeviceId: v.id("agentDevices"),
    category: v.any(),
    message: v.optional(v.any()),
    contactName: v.optional(v.any()),
    contactPhone: v.optional(v.any()),
  },
  handler: async (ctx, a) => {
    const ad = await liveAgent(ctx, a.agentDeviceId);
    const category = (HELP_CATEGORIES as readonly unknown[]).includes(a.category) ? (a.category as (typeof HELP_CATEGORIES)[number]) : undefined;
    if (!category) return fail("VALIDATION", `category must be one of ${HELP_CATEGORIES.join(", ")}`);
    const message = optText(a.message, MAX_MESSAGE, "message");
    const contactName = optText(a.contactName, MAX_NAME, "contactName");
    const contactPhone = optText(a.contactPhone, MAX_PHONE, "contactPhone");
    const now = Date.now();
    const recent = await ctx.db.query("deviceHelpRequests").withIndex("by_device", (q) => q.eq("deviceId", ad.deviceId)).order("desc").take(HELP_RATE_PER_HOUR);
    if (recent.filter((r) => now - r.createdAt < HOUR_MS).length >= HELP_RATE_PER_HOUR) {
      fail("RATE_LIMITED", `At most ${HELP_RATE_PER_HOUR} help requests per hour. Please wait before sending another`);
    }
    const id = await ctx.db.insert("deviceHelpRequests", {
      deviceId: ad.deviceId,
      agentDeviceId: ad._id,
      category,
      message,
      contactName,
      contactPhone,
      status: "open",
      createdAt: now,
    });
    await audit(ctx, { actor: { sub: `agent:${ad._id}` }, action: "agent.help.request", targetType: "deviceHelpRequest", targetId: id, deviceId: ad.deviceId, meta: { category } });
    return { id: id as string };
  },
});

export const list = internalQuery({
  args: {
    actor: vActor,
    args: v.object({ status: v.optional(v.union(v.literal("open"), v.literal("resolved"))), deviceId: v.optional(v.id("devices")), limit: v.optional(v.number()) }),
  },
  handler: async (ctx, { args }) => {
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 50), 1), LIMITS.pageSize);
    const both = args.deviceId !== undefined && args.status !== undefined;
    const q = args.deviceId
      ? ctx.db.query("deviceHelpRequests").withIndex("by_device", (x) => x.eq("deviceId", args.deviceId!))
      : args.status
        ? ctx.db.query("deviceHelpRequests").withIndex("by_status", (x) => x.eq("status", args.status!))
        : ctx.db.query("deviceHelpRequests");
    let rows = await q.order("desc").take(both ? 500 : limit);
    if (both) rows = rows.filter((r) => r.status === args.status);
    rows = rows.slice(0, limit);
    const devices = new Map<string, { assetTag: string; locationName?: string }>();
    const items = [];
    for (const r of rows) {
      if (!devices.has(r.deviceId)) {
        const d = await ctx.db.get(r.deviceId);
        const loc = d?.locationId ? await ctx.db.get(d.locationId) : null;
        devices.set(r.deviceId, { assetTag: d?.assetTag ?? "", locationName: loc?.name });
      }
      const dv = devices.get(r.deviceId)!;
      const { agentDeviceId: _a, ...rest } = r;
      items.push({ ...rest, assetTag: dv.assetTag, ...(dv.locationName ? { locationName: dv.locationName } : {}) });
    }
    return { items };
  },
});

export const resolve = internalMutation({
  args: { actor: vActor, args: v.object({ id: v.id("deviceHelpRequests"), note: v.optional(v.string()) }) },
  handler: async (ctx, { actor, args }) => {
    if (!ADMIN_ROLES.some((r) => r === actor.role)) fail("FORBIDDEN", "Admin access required");
    const r = await ctx.db.get(args.id);
    if (!r) fail("NOT_FOUND", "Help request not found");
    if (r.status === "resolved") fail("CONFLICT", "This help request is already resolved");
    const note = args.note?.trim();
    if (note && note.length > LIMITS.shortText) fail("VALIDATION", `note is too long (max ${LIMITS.shortText} characters)`);
    await ctx.db.patch(r._id, { status: "resolved", resolvedAt: Date.now(), resolvedBySub: actor.sub, resolvedByName: actor.name, resolveNote: note || undefined });
    await audit(ctx, { actor, action: "help.resolve", targetType: "deviceHelpRequest", targetId: r._id, deviceId: r.deviceId, meta: { category: r.category, hasNote: !!note } });
    return { ok: true };
  },
});
