import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { vActor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { ensurePolicySeeded } from "./policies";
import { getProvider } from "./provider";
import { requireConnected, viaProvider } from "./util";

const MAX_MINUTES = 60;

export const prepare = internalQuery({
  args: { deviceId: v.id("devices"), policyKey: v.string() },
  handler: async (ctx, a) => {
    const { enterpriseName } = await requireConnected(ctx);
    const device = await ctx.db.get(a.deviceId);
    if (!device) fail("NOT_FOUND", "Device not found");
    if (device.status === "retired" || device.retiredAt !== undefined) fail("CONFLICT", "A retired device cannot be enrolled");
    const policy = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", a.policyKey)).first();
    return { enterpriseName, policy: policy ? { body: policy.body as Record<string, unknown>, providerName: policy.providerName } : null };
  },
});

export const seedPolicies = internalMutation({
  args: {},
  handler: async (ctx) => {
    await ensurePolicySeeded(ctx);
  },
});

// Stores metadata only. The token value and the QR payload are never persisted (not here, not in the audit log).
export const record = internalMutation({
  args: {
    actor: vActor,
    deviceId: v.id("devices"),
    policyKey: v.string(),
    providerTokenName: v.optional(v.string()),
    expiresAt: v.number(),
  },
  handler: async (ctx, a) => {
    const now = Date.now();
    const enrollmentId = await ctx.db.insert("mdmEnrollments", {
      deviceId: a.deviceId,
      policyKey: a.policyKey,
      providerTokenName: a.providerTokenName,
      oneTimeUse: true,
      expiresAt: a.expiresAt,
      createdBySub: a.actor.sub,
      createdAt: now,
    });
    await ctx.db.patch(a.deviceId, { mdmPolicyKey: a.policyKey, updatedAt: now });
    await audit(ctx, {
      actor: a.actor,
      action: "mdm.enroll.create",
      targetType: "mdmEnrollment",
      targetId: enrollmentId,
      deviceId: a.deviceId,
      meta: { policyKey: a.policyKey, expiresAt: a.expiresAt },
    });
    return enrollmentId;
  },
});

export const create = internalAction({
  args: {
    actor: vActor,
    args: v.object({ deviceId: v.id("devices"), policyKey: v.string(), durationMinutes: v.optional(v.number()) }),
  },
  handler: async (ctx, { actor, args }): Promise<{ enrollmentId: string; qrPayload: string; expiresAt: number }> => {
    const minutes = args.durationMinutes ?? MAX_MINUTES;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) fail("VALIDATION", `durationMinutes must be between 1 and ${MAX_MINUTES}`);
    await ctx.runMutation(internal.mdm.enroll.seedPolicies, {});
    const prep: { enterpriseName: string; policy: { body: Record<string, unknown>; providerName?: string } | null } = await ctx.runQuery(
      internal.mdm.enroll.prepare,
      { deviceId: args.deviceId, policyKey: args.policyKey },
    );
    if (!prep.policy) fail("NOT_FOUND", "Policy not found");
    const provider = getProvider();
    let policyName = prep.policy.providerName;
    if (!policyName) {
      const r = await viaProvider(() => provider.upsertPolicy({ enterpriseName: prep.enterpriseName, policyKey: args.policyKey, body: prep.policy!.body }));
      policyName = r.providerName;
      await ctx.runMutation(internal.mdm.policies.markSynced, { key: args.policyKey, providerName: policyName });
    }
    const tok = await viaProvider(() =>
      provider.createEnrollment({
        enterpriseName: prep.enterpriseName,
        policyName: policyName!,
        assetId: args.deviceId,
        durationSeconds: minutes * 60,
      }),
    );
    const enrollmentId: string = await ctx.runMutation(internal.mdm.enroll.record, {
      actor,
      deviceId: args.deviceId,
      policyKey: args.policyKey,
      providerTokenName: tok.tokenName,
      expiresAt: tok.expiresAt,
    });
    return { enrollmentId, qrPayload: tok.qrPayload, expiresAt: tok.expiresAt };
  },
});

export const loadForRevoke = internalQuery({
  args: { enrollmentId: v.id("mdmEnrollments") },
  handler: async (ctx, a) => {
    await requireConnected(ctx);
    const e = await ctx.db.get(a.enrollmentId);
    if (!e) fail("NOT_FOUND", "Enrollment not found");
    return { providerTokenName: e.providerTokenName, revokedAt: e.revokedAt, consumedAt: e.consumedAt };
  },
});

export const markRevoked = internalMutation({
  args: { actor: vActor, enrollmentId: v.id("mdmEnrollments") },
  handler: async (ctx, a) => {
    const e = await ctx.db.get(a.enrollmentId);
    if (!e) fail("NOT_FOUND", "Enrollment not found");
    if (e.revokedAt !== undefined) return;
    await ctx.db.patch(a.enrollmentId, { revokedAt: Date.now() });
    await audit(ctx, {
      actor: a.actor,
      action: "mdm.enroll.revoke",
      targetType: "mdmEnrollment",
      targetId: a.enrollmentId,
      deviceId: e.deviceId,
      meta: { policyKey: e.policyKey },
    });
  },
});

export const revoke = internalAction({
  args: { actor: vActor, args: v.object({ enrollmentId: v.id("mdmEnrollments") }) },
  handler: async (ctx, { actor, args }): Promise<{ ok: true }> => {
    const e: { providerTokenName?: string; revokedAt?: number; consumedAt?: number } = await ctx.runQuery(internal.mdm.enroll.loadForRevoke, {
      enrollmentId: args.enrollmentId,
    });
    if (e.revokedAt !== undefined) return { ok: true };
    if (e.consumedAt !== undefined) fail("CONFLICT", "This enrollment was already used");
    const tokenName = e.providerTokenName;
    if (tokenName) await viaProvider(() => getProvider().revokeEnrollment({ tokenName }));
    await ctx.runMutation(internal.mdm.enroll.markRevoked, { actor, enrollmentId: args.enrollmentId });
    return { ok: true };
  },
});
