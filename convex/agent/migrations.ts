import { internalMutation } from "../_generated/server";
import { audit } from "../lib/audit";
import { APPROVAL_WINDOW_MS } from "../mdm/catalog";
import { changedTopLevelKeys } from "../mdm/policies";
import { stripPin } from "./pin";
import { buildAgentPolicy, DEFAULT_AGENT_POLICY_KEY, ensureAgentPolicySeeded } from "./util";

/**
 * One-time (agent 1.4.0): PROPOSES adding `apps` and `moonlitWallpaper` to the already-seeded Store Lock policy. It never
 * edits the policy itself: it files an ordinary destructive `policy_change` that an admin approves in MyMoonlit, like any
 * other policy change. Idempotent: no proposal when the keys are already there or one is already awaiting approval.
 */
export const addLockdownFields = internalMutation({
  args: {},
  handler: async (ctx) => {
    await ensureAgentPolicySeeded(ctx);
    const p = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", DEFAULT_AGENT_POLICY_KEY)).first();
    if (!p) return { proposed: false as const, added: [] as string[] };
    const cur = stripPin(p.body) as Record<string, unknown>;
    const body = { ...cur };
    const seed = buildAgentPolicy();
    const added: string[] = [];
    for (const k of ["apps", "moonlitWallpaper"] as const) {
      if (body[k] === undefined) {
        body[k] = seed[k];
        added.push(k);
      }
    }
    if (added.length === 0) return { proposed: false as const, added };
    const now = Date.now();
    const open = await ctx.db.query("mdmCommands").withIndex("by_status", (q) => q.eq("status", "awaiting_approval")).take(200);
    if (open.some((c) => c.type === "policy_change" && !c.deviceId && c.targetKey === p.key && c.approvalDeadline! >= now)) {
      return { proposed: false as const, added, reason: "already_pending" };
    }
    const changedKeys = changedTopLevelKeys(cur, body);
    const commandId = await ctx.db.insert("mdmCommands", {
      type: "policy_change",
      tier: "destructive",
      targetKey: p.key,
      reason: "Agent 1.4.0: lock store tablets to Moonlit apps and set the Moonlit wallpaper",
      params: { policyKey: p.key, body, baseVersion: p.version, changedKeys },
      requestedBySub: "system",
      requestedByName: "Moonlit (agent 1.4.0 rollout)",
      requestedAt: now,
      via: "system",
      status: "awaiting_approval",
      approvalDeadline: now + APPROVAL_WINDOW_MS,
    });
    await audit(ctx, { actor: "system", action: "mdm.command.request", targetType: "mdmCommand", targetId: commandId, meta: { type: "policy_change", tier: "destructive", policyKey: p.key, changedKeys } });
    return { proposed: true as const, commandId, added };
  },
});
