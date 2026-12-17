import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { vActor } from "./lib/actor";
import { audit } from "./lib/audit";
import { hmacHex, last4, open, seal } from "./lib/crypto";
import { fail } from "./lib/errors";
import { checkArgs, nullableFields, optionalFields, toChanges } from "./lib/validate";
import { vConnectionKind, vConnectionStatus } from "./shared";

// Never accepts passwords, PINs or PUKs: the validators below have no such fields, and the RPC layer
// additionally rejects any key that looks like one (lib/validate.ts rejectSecretKeys).

const optionalConnectionFields = {
  label: v.string(),
  iccid: v.string(),
  eid: v.string(),
  phoneNumber: v.string(),
  planName: v.string(),
  dataAllowance: v.string(),
  monthlyCostCents: v.number(),
  currency: v.string(),
  renewalDate: v.number(),
  accountRef: v.string(),
  notes: v.string(),
  startedAt: v.number(),
};

async function getConnection(ctx: MutationCtx, id: Id<"deviceConnections">): Promise<Doc<"deviceConnections">> {
  const c = await ctx.db.get(id);
  if (!c) fail("NOT_FOUND", "Connection not found");
  return c;
}

function cleanIccid(raw: string): string {
  const s = raw.replace(/[\s-]/g, "");
  if (!/^\d{18,22}$/.test(s)) fail("VALIDATION", "ICCID must be 18 to 22 digits");
  return s;
}

// An ICCID may be active on only one connection.
async function assertIccidFree(ctx: MutationCtx, hash: string, excludeId?: Id<"deviceConnections">) {
  const rows = await ctx.db.query("deviceConnections").withIndex("by_iccid_hash", (q) => q.eq("iccidHash", hash)).collect();
  if (rows.some((r) => r._id !== excludeId && r.status === "active")) fail("CONFLICT", "This ICCID is already active on a device");
}

async function sealIccid(raw: string) {
  const iccid = cleanIccid(raw);
  return { iccid: await seal(iccid), iccidLast4: last4(iccid), iccidHash: await hmacHex(iccid) };
}

export const create = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      deviceId: v.id("devices"),
      kind: vConnectionKind,
      provider: v.string(),
      status: v.optional(vConnectionStatus),
      ...optionalFields(optionalConnectionFields),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args);
    if (!(await ctx.db.get(args.deviceId))) fail("NOT_FOUND", "Device not found");
    if (!args.provider.trim()) fail("VALIDATION", "Provider is required");
    const status = args.status ?? "active";

    const { iccid, ...rest } = args;
    let sealed = {};
    if (iccid !== undefined) {
      sealed = await sealIccid(iccid);
      if (status === "active") await assertIccidFree(ctx, (sealed as { iccidHash: string }).iccidHash);
    }
    const now = Date.now();
    const connectionId = await ctx.db.insert("deviceConnections", { ...rest, ...sealed, status, createdAt: now, updatedAt: now });
    await audit(ctx, {
      actor,
      action: "connection.create",
      targetType: "connection",
      targetId: connectionId,
      deviceId: args.deviceId,
      meta: { fields: Object.keys(args) },
    });
    return { connectionId };
  },
});

export const update = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      connectionId: v.id("deviceConnections"),
      patch: v.object({
        ...optionalFields({ kind: vConnectionKind, provider: v.string(), status: vConnectionStatus }),
        ...nullableFields(optionalConnectionFields),
      }),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args.patch);
    const conn = await getConnection(ctx, args.connectionId);
    const { changes, fields } = toChanges(args.patch);

    if ("iccid" in changes) {
      const raw = changes.iccid as string | undefined;
      delete changes.iccid;
      if (raw === undefined) Object.assign(changes, { iccid: undefined, iccidLast4: undefined, iccidHash: undefined });
      else Object.assign(changes, await sealIccid(raw));
    }
    const hash = ("iccidHash" in changes ? changes.iccidHash : conn.iccidHash) as string | undefined;
    const status = (changes.status as Doc<"deviceConnections">["status"] | undefined) ?? conn.status;
    if (hash && status === "active") await assertIccidFree(ctx, hash, conn._id);

    await ctx.db.patch(conn._id, { ...changes, updatedAt: Date.now() });
    await audit(ctx, { actor, action: "connection.update", targetType: "connection", targetId: conn._id, deviceId: conn.deviceId, meta: { fields } });
    return { ok: true };
  },
});

export const end = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      connectionId: v.id("deviceConnections"),
      endedAt: v.optional(v.number()),
      status: v.union(v.literal("cancelled"), v.literal("suspended")),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    const conn = await getConnection(ctx, args.connectionId);
    const now = Date.now();
    await ctx.db.patch(conn._id, {
      status: args.status,
      endedAt: args.endedAt ?? (args.status === "cancelled" ? now : undefined),
      updatedAt: now,
    });
    await audit(ctx, {
      actor,
      action: "connection.end",
      targetType: "connection",
      targetId: conn._id,
      deviceId: conn.deviceId,
      meta: { from: conn.status, to: args.status },
    });
    return { ok: true };
  },
});

export const revealIccid = internalMutation({
  args: { actor: vActor, args: v.object({ connectionId: v.id("deviceConnections") }) },
  handler: async (ctx, { actor, args }) => {
    const conn = await getConnection(ctx, args.connectionId);
    if (!conn.iccid) fail("NOT_FOUND", "No ICCID stored");
    const iccid = await open(conn.iccid);
    await audit(ctx, { actor, action: "connection.reveal", targetType: "connection", targetId: conn._id, deviceId: conn.deviceId });
    return { iccid };
  },
});
