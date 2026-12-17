import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { vActor } from "./lib/actor";
import { audit } from "./lib/audit";
import { fail } from "./lib/errors";
import { checkArgs, nullableFields, optionalFields, toChanges } from "./lib/validate";
import { validateExitPin, MAX_EXIT_CODES } from "./agent/pin";
import type { Actor } from "./lib/actor";
import { ADMIN_ROLES, vLocationKind } from "./shared";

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
    for (const { exitCodes, ...l } of rows) items.push({ ...l, exitCodeCount: exitCodes?.length ?? 0, deviceCount: await activeDeviceCount(ctx, l._id) });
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

// ---------- store exit codes (docs/AGENT.md section 7) ----------

const EXIT_LABEL_MAX = 40;

function requireProtective(actor: Actor) {
  if (actor.via !== "portal") fail("FORBIDDEN", "Exit codes can only be changed from the MyMoonlit portal");
  if (!ADMIN_ROLES.some((r) => r === actor.role)) fail("FORBIDDEN", "Admin access required");
}

/** The tablets at this location see a new policy version and refetch their supportPins. */
async function bumpLocationAgents(ctx: MutationCtx, locationId: Id<"deviceLocations">) {
  const devices = await ctx.db.query("devices").withIndex("by_location", (q) => q.eq("locationId", locationId)).collect();
  for (const d of devices) {
    if (d.status === "retired") continue;
    const agents = await ctx.db.query("agentDevices").withIndex("by_device", (q) => q.eq("deviceId", d._id)).collect();
    for (const ad of agents) if (ad.revokedAt === undefined) await ctx.db.patch(ad._id, { pinRev: (ad.pinRev ?? 0) + 1 });
  }
}

function newCodeId(): string {
  const b = new Uint8Array(9);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

export const exitCodesList = internalQuery({
  args: { actor: vActor, args: v.object({ locationId: v.id("deviceLocations") }) },
  handler: async (ctx, { args }) => {
    const loc = await getLocation(ctx, args.locationId);
    return (loc.exitCodes ?? []).map((c) => ({ id: c.id, label: c.label, createdAt: c.createdAt }));
  },
});

export const exitCodesSet = internalMutation({
  args: { actor: vActor, args: v.object({ locationId: v.id("deviceLocations"), label: v.string(), pin: v.any(), phrase: v.string() }) },
  handler: async (ctx, { actor, args }) => {
    requireProtective(actor);
    const loc = await getLocation(ctx, args.locationId);
    if (args.phrase !== loc.name) fail("VALIDATION", "Type the location name to confirm");
    const label = args.label.trim();
    if (label.length < 1 || label.length > EXIT_LABEL_MAX) fail("VALIDATION", `label must be 1 to ${EXIT_LABEL_MAX} characters`);
    const pin = validateExitPin(args.pin);
    const codes = [...(loc.exitCodes ?? [])];
    const at = codes.findIndex((c) => c.label.toLowerCase() === label.toLowerCase());
    const now = Date.now();
    let id: string;
    if (at >= 0) {
      id = codes[at].id;
      codes[at] = { id, label, pin, createdAt: now, createdBySub: actor.sub };
    } else {
      if (codes.length >= MAX_EXIT_CODES) fail("CONFLICT", `A location can have at most ${MAX_EXIT_CODES} exit codes`);
      id = newCodeId();
      codes.push({ id, label, pin, createdAt: now, createdBySub: actor.sub });
    }
    await ctx.db.patch(loc._id, { exitCodes: codes });
    await bumpLocationAgents(ctx, loc._id);
    await audit(ctx, { actor, action: "location.exitCode.set", targetType: "location", targetId: loc._id, meta: { label, replaced: at >= 0 } });
    return { id, replaced: at >= 0 };
  },
});

export const exitCodesRemove = internalMutation({
  args: { actor: vActor, args: v.object({ locationId: v.id("deviceLocations"), id: v.string(), phrase: v.string() }) },
  handler: async (ctx, { actor, args }) => {
    requireProtective(actor);
    const loc = await getLocation(ctx, args.locationId);
    if (args.phrase !== loc.name) fail("VALIDATION", "Type the location name to confirm");
    const codes = loc.exitCodes ?? [];
    const code = codes.find((c) => c.id === args.id);
    if (!code) fail("NOT_FOUND", "Exit code not found");
    await ctx.db.patch(loc._id, { exitCodes: codes.filter((c) => c.id !== args.id) });
    await bumpLocationAgents(ctx, loc._id);
    await audit(ctx, { actor, action: "location.exitCode.remove", targetType: "location", targetId: loc._id, meta: { label: code.label } });
    return { ok: true };
  },
});
