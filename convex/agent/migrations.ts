import { internalMutation } from "../_generated/server";
import { audit } from "../lib/audit";
import { buildAgentPolicy, DEFAULT_AGENT_POLICY_KEY, ensureAgentPolicySeeded } from "./util";

/**
 * One-time (agent 1.4.0): adds `apps` and `moonlitWallpaper` to the already-seeded Store Lock policy when absent and bumps
 * its version so tablets refetch. Idempotent: a second run changes nothing. Run by the founder, never automatically.
 */
export const addLockdownFields = internalMutation({
  args: {},
  handler: async (ctx) => {
    await ensureAgentPolicySeeded(ctx);
    const p = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", DEFAULT_AGENT_POLICY_KEY)).first();
    if (!p) return { patched: false, version: 0, added: [] as string[] };
    const body = { ...((p.body ?? {}) as Record<string, unknown>) };
    const seed = buildAgentPolicy();
    const added: string[] = [];
    for (const k of ["apps", "moonlitWallpaper"] as const) {
      if (body[k] === undefined) {
        body[k] = seed[k];
        added.push(k);
      }
    }
    if (added.length === 0) return { patched: false, version: p.version, added };
    const version = p.version + 1;
    await ctx.db.patch(p._id, { body, version, updatedBySub: "system", updatedAt: Date.now() });
    await audit(ctx, { actor: "system", action: "agent.policy.migrate", targetType: "agentPolicy", targetId: p._id, meta: { policyKey: p.key, added, version } });
    return { patched: true, version, added };
  },
});
