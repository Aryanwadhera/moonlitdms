import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { vActor } from "./lib/actor";
import { audit } from "./lib/audit";
import { fail } from "./lib/errors";
import { checkArgs, nullableFields, optionalFields, toChanges } from "./lib/validate";
import { vLocationKind } from "./shared";

const optionalLocationFields = {
  address: v.string(),
  passportBusinessId: v.string(),
  passportLocationId: v.string(),
  notes: v.string(),
};

async function getLocation(ctx: QueryCtx, id: Id<"deviceLocations">): Promise<Doc<"deviceLocations">> {
  const loc = await ctx.db.get(id);
  if (!loc) fail("NOT_FOUND", "Location not found");
  return loc;
}

async function activeDeviceCount(ctx: QueryCtx, id: Id<"deviceLocations">): Promise<number> {
  const devices = await ctx.db.query("devices").withIndex("by_location", (q) => q.eq("locationId", id)).collect();
  return devices.filter((d) => d.status !== "retired").length;
}

export const list = internalQuery({
  args: { actor: vActor, args: v.object({ includeArchived: v.optional(v.boolean()) }) },
  handler: async (ctx, { args }) => {
    let rows = await ctx.db.query("deviceLocations").withIndex("by_name").collect();
    if (!args.includeArchived) rows = rows.filter((l) => !l.archivedAt);
    const items = [];
    for (const l of rows) items.push({ ...l, deviceCount: await activeDeviceCount(ctx, l._id) });
    return { items };
  },
});

export const create = internalMutation({
  args: {
    actor: vActor,
    args: v.object({ name: v.string(), kind: vLocationKind, ...optionalFields(optionalLocationFields) }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args);
    const name = args.name.trim();
    if (!name) fail("VALIDATION", "Name is required");
    const locationId = await ctx.db.insert("deviceLocations", { ...args, name, createdAt: Date.now() });
    await audit(ctx, { actor, action: "location.create", targetType: "location", targetId: locationId, meta: { fields: Object.keys(args) } });
    return { locationId };
  },
});

export const update = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      locationId: v.id("deviceLocations"),
      patch: v.object({ ...optionalFields({ name: v.string(), kind: vLocationKind }), ...nullableFields(optionalLocationFields) }),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args.patch);
    const loc = await getLocation(ctx, args.locationId);
    const { changes, fields } = toChanges(args.patch);
    if (typeof changes.name === "string" && !changes.name.trim()) fail("VALIDATION", "Name cannot be empty");
    await ctx.db.patch(loc._id, changes);
    await audit(ctx, { actor, action: "location.update", targetType: "location", targetId: loc._id, meta: { fields } });
    return { ok: true };
  },
});

export const archive = internalMutation({
  args: { actor: vActor, args: v.object({ locationId: v.id("deviceLocations") }) },
  handler: async (ctx, { actor, args }) => {
    const loc = await getLocation(ctx, args.locationId);
    const count = await activeDeviceCount(ctx, loc._id);
    if (count > 0) fail("CONFLICT", `${count} device(s) are still at this location`);
    await ctx.db.patch(loc._id, { archivedAt: Date.now() });
    await audit(ctx, { actor, action: "location.archive", targetType: "location", targetId: loc._id });
    return { ok: true };
  },
});
