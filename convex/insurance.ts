import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { vActor } from "./lib/actor";
import { audit } from "./lib/audit";
import { last4, open, seal } from "./lib/crypto";
import { fail } from "./lib/errors";
import { checkArgs, nullableFields, optionalFields, toChanges } from "./lib/validate";
import { vClaimStatus, vInsuranceStatus } from "./shared";

const vPremiumPeriod = v.union(v.literal("monthly"), v.literal("yearly"), v.literal("one_time"));

const optionalInsuranceFields = {
  coverageType: v.string(),
  coverageLimitCents: v.number(),
  deductibleCents: v.number(),
  premiumCents: v.number(),
  premiumPeriod: vPremiumPeriod,
  endDate: v.number(),
  brokerContact: v.string(),
  notes: v.string(),
};

const optionalClaimFields = {
  filedDate: v.number(),
  claimNumber: v.string(),
  amountClaimedCents: v.number(),
  amountPaidCents: v.number(),
  notes: v.string(),
};

async function getInsurance(ctx: MutationCtx, id: Id<"deviceInsurance">): Promise<Doc<"deviceInsurance">> {
  const row = await ctx.db.get(id);
  if (!row) fail("NOT_FOUND", "Insurance record not found");
  return row;
}

function checkDates(startDate: number, endDate: number | undefined) {
  if (endDate !== undefined && endDate < startDate) fail("VALIDATION", "End date is before the start date");
}

async function sealPolicy(policyNumber: string) {
  const trimmed = policyNumber.trim();
  if (!trimmed) fail("VALIDATION", "Policy number cannot be empty");
  return { policyNumber: await seal(trimmed), policyNumberLast4: last4(trimmed) };
}

export const create = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      deviceId: v.id("devices"),
      insurer: v.string(),
      policyNumber: v.optional(v.string()),
      currency: v.string(),
      startDate: v.number(),
      replaceAs: v.optional(v.union(v.literal("expired"), v.literal("cancelled"))),
      ...optionalFields(optionalInsuranceFields),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args);
    const device = await ctx.db.get(args.deviceId);
    if (!device) fail("NOT_FOUND", "Device not found");
    if (!args.insurer.trim()) fail("VALIDATION", "Insurer is required");
    checkDates(args.startDate, args.endDate);

    const { deviceId, policyNumber, replaceAs, ...rest } = args;
    const now = Date.now();
    const sealed = policyNumber !== undefined ? await sealPolicy(policyNumber) : {};

    // One active row per device: the previous one becomes history.
    const existing = await ctx.db.query("deviceInsurance").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).collect();
    const replaced: Id<"deviceInsurance">[] = [];
    for (const old of existing.filter((i) => i.status === "active")) {
      await ctx.db.patch(old._id, { status: replaceAs ?? "expired", updatedAt: now });
      replaced.push(old._id);
    }

    const insuranceId = await ctx.db.insert("deviceInsurance", {
      ...rest,
      ...sealed,
      deviceId,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await audit(ctx, {
      actor,
      action: "insurance.create",
      targetType: "insurance",
      targetId: insuranceId,
      deviceId,
      meta: { fields: Object.keys(args).filter((k) => k !== "replaceAs"), replaced, replacedAs: replaced.length ? (replaceAs ?? "expired") : undefined },
    });
    return { insuranceId };
  },
});

export const update = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      insuranceId: v.id("deviceInsurance"),
      patch: v.object({
        ...optionalFields({ insurer: v.string(), currency: v.string(), startDate: v.number() }),
        ...nullableFields({ policyNumber: v.string(), ...optionalInsuranceFields }),
      }),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args.patch);
    const row = await getInsurance(ctx, args.insuranceId);
    const { changes, fields } = toChanges(args.patch);
    if (typeof changes.insurer === "string" && !changes.insurer.trim()) fail("VALIDATION", "Insurer cannot be empty");
    checkDates((changes.startDate as number | undefined) ?? row.startDate, "endDate" in changes ? (changes.endDate as number | undefined) : row.endDate);

    if ("policyNumber" in changes) {
      const pn = changes.policyNumber as string | undefined;
      delete changes.policyNumber;
      if (pn === undefined) Object.assign(changes, { policyNumber: undefined, policyNumberLast4: undefined });
      else Object.assign(changes, await sealPolicy(pn));
    }
    await ctx.db.patch(row._id, { ...changes, updatedAt: Date.now() });
    await audit(ctx, { actor, action: "insurance.update", targetType: "insurance", targetId: row._id, deviceId: row.deviceId, meta: { fields } });
    return { ok: true };
  },
});

export const setStatus = internalMutation({
  args: { actor: vActor, args: v.object({ insuranceId: v.id("deviceInsurance"), status: vInsuranceStatus }) },
  handler: async (ctx, { actor, args }) => {
    const row = await getInsurance(ctx, args.insuranceId);
    if (args.status === "active" && row.status !== "active") {
      const others = await ctx.db.query("deviceInsurance").withIndex("by_device", (q) => q.eq("deviceId", row.deviceId)).collect();
      if (others.some((o) => o._id !== row._id && o.status === "active")) {
        fail("CONFLICT", "This device already has an active insurance record");
      }
    }
    await ctx.db.patch(row._id, { status: args.status, updatedAt: Date.now() });
    await audit(ctx, {
      actor,
      action: "insurance.setStatus",
      targetType: "insurance",
      targetId: row._id,
      deviceId: row.deviceId,
      meta: { from: row.status, to: args.status },
    });
    return { ok: true };
  },
});

// A mutation, so the reveal and its audit row commit together.
export const revealPolicyNumber = internalMutation({
  args: { actor: vActor, args: v.object({ insuranceId: v.id("deviceInsurance") }) },
  handler: async (ctx, { actor, args }) => {
    const row = await getInsurance(ctx, args.insuranceId);
    if (!row.policyNumber) fail("NOT_FOUND", "No policy number stored");
    const policyNumber = await open(row.policyNumber);
    await audit(ctx, { actor, action: "insurance.reveal", targetType: "insurance", targetId: row._id, deviceId: row.deviceId });
    return { policyNumber };
  },
});

// ---------- claims ----------

export const createClaim = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      insuranceId: v.id("deviceInsurance"),
      status: v.optional(vClaimStatus),
      incidentDate: v.number(),
      currency: v.string(),
      ...optionalFields(optionalClaimFields),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args);
    const ins = await getInsurance(ctx, args.insuranceId);
    const now = Date.now();
    const claimId = await ctx.db.insert("insuranceClaims", {
      ...args,
      status: args.status ?? "draft",
      deviceId: ins.deviceId,
      createdAt: now,
      updatedAt: now,
    });
    await audit(ctx, { actor, action: "claim.create", targetType: "claim", targetId: claimId, deviceId: ins.deviceId, meta: { fields: Object.keys(args) } });
    return { claimId };
  },
});

export const updateClaim = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      claimId: v.id("insuranceClaims"),
      patch: v.object({
        ...optionalFields({ status: vClaimStatus, incidentDate: v.number(), currency: v.string() }),
        ...nullableFields(optionalClaimFields),
      }),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args.patch);
    const claim = await ctx.db.get(args.claimId);
    if (!claim) fail("NOT_FOUND", "Claim not found");
    const { changes, fields } = toChanges(args.patch);
    await ctx.db.patch(claim._id, { ...changes, updatedAt: Date.now() });
    await audit(ctx, { actor, action: "claim.update", targetType: "claim", targetId: claim._id, deviceId: claim.deviceId, meta: { fields } });
    return { ok: true };
  },
});
