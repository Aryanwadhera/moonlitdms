import { v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import { vActor, type Actor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { ADMIN_ROLES } from "../shared";
import { validateExitPin, type SupportPin } from "./pin";

/*
 * The Moonlit staff code (docs/AGENT.md section 7, agent >= 1.7.0): one code for every Moonlit tablet that opens the
 * normal Android OS from the agent's own screens. Store codes (per location) only take a tablet back to the Moonlit drawer.
 * MyMoonlit computes the PBKDF2-SHA256 hash; a plaintext code never reaches moonlitdms. Stored as a single row.
 */

const KEY = "default";
export const STAFF_CODE_ID = "staff";
export const STAFF_CODE_LABEL = "Moonlit staff";
export const STAFF_CODE_PHRASE = "staff code";

export async function getStaffCode(ctx: QueryCtx | MutationCtx): Promise<SupportPin | null> {
  const row = await ctx.db.query("agentStaffCode").withIndex("by_key", (q) => q.eq("key", KEY)).first();
  return row?.pin ?? null;
}

function requirePortalAdmin(actor: Actor) {
  if (actor.via !== "portal") fail("FORBIDDEN", "The staff code can only be changed from the MyMoonlit portal");
  if (!ADMIN_ROLES.some((r) => r === actor.role)) fail("FORBIDDEN", "Admin access required");
}

/** Every live agent sees a new policy version and refetches its codes. */
async function bumpAllAgents(ctx: MutationCtx) {
  const agents = await ctx.db.query("agentDevices").collect();
  for (const ad of agents) if (ad.revokedAt === undefined) await ctx.db.patch(ad._id, { pinRev: (ad.pinRev ?? 0) + 1 });
}

async function write(ctx: MutationCtx, pin: SupportPin, bySub: string) {
  const row = await ctx.db.query("agentStaffCode").withIndex("by_key", (q) => q.eq("key", KEY)).first();
  const now = Date.now();
  if (row) await ctx.db.patch(row._id, { pin, updatedAt: now, updatedBySub: bySub });
  else await ctx.db.insert("agentStaffCode", { key: KEY, pin, updatedAt: now, updatedBySub: bySub });
  await bumpAllAgents(ctx);
  return { replaced: row !== null };
}

/** `agent.staffCode.get`: whether a staff code is set and when it last changed. Never the hash. */
export const get = internalQuery({
  args: { actor: vActor, args: v.object({}) },
  handler: async (ctx) => {
    const row = await ctx.db.query("agentStaffCode").withIndex("by_key", (q) => q.eq("key", KEY)).first();
    return row ? { set: true, updatedAt: row.updatedAt, updatedBySub: row.updatedBySub } : { set: false };
  },
});

/** `agent.staffCode.set` (protective: portal only, admins, phrase "staff code"). */
export const set = internalMutation({
  args: { actor: vActor, args: v.object({ pin: v.any(), phrase: v.string() }) },
  handler: async (ctx, { actor, args }) => {
    requirePortalAdmin(actor);
    if (args.phrase.trim().toLowerCase() !== STAFF_CODE_PHRASE) fail("VALIDATION", `Type "${STAFF_CODE_PHRASE}" to confirm`);
    const pin = validateExitPin(args.pin);
    const r = await write(ctx, pin, actor.sub);
    await audit(ctx, { actor, action: "agent.staffCode.set", targetType: "system", targetId: "staffCode", meta: { replaced: r.replaced } });
    return { ok: true, replaced: r.replaced };
  },
});

/**
 * One-time setup from the CLI (not an RPC op): sets the default staff code only when none exists. Takes the hash, never
 * the code. Audited as the system.
 */
export const seedDefault = internalMutation({
  args: { pin: v.any() },
  handler: async (ctx, args) => {
    if (await getStaffCode(ctx)) return { seeded: false, reason: "already_set" };
    const pin = validateExitPin(args.pin);
    await write(ctx, pin, "system");
    await audit(ctx, { actor: "system", action: "agent.staffCode.set", targetType: "system", targetId: "staffCode", meta: { replaced: false, seeded: true } });
    return { seeded: true };
  },
});
