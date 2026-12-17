import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { changedTopLevelKeys } from "../mdm/policies";
import { stripPin } from "./pin";
import { activeAgentFor } from "./util";

/** Approved policy proposal: writes the body and bumps the version. The agents see the new policyVersion in their next heartbeat. */
export async function applyPolicyProposal(ctx: MutationCtx, c: Doc<"mdmCommands">, approver: { sub: string; name?: string }) {
  const p = (c.params ?? {}) as { policyKey: string; body: unknown; baseVersion: number };
  const cur = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", p.policyKey)).first();
  const curVersion = cur?.version ?? 0;
  if (curVersion !== p.baseVersion) fail("CONFLICT", "The policy changed after this proposal was made. Reject it and propose again");
  const now = Date.now();
  const version = curVersion + 1;
  const changedKeys = changedTopLevelKeys(stripPin(cur?.body), p.body);
  if (cur) await ctx.db.patch(cur._id, { body: p.body, version, updatedBySub: c.requestedBySub, updatedAt: now });
  else await ctx.db.insert("agentPolicies", { key: p.policyKey, displayName: p.policyKey, body: p.body, version, updatedBySub: c.requestedBySub, updatedAt: now });
  await audit(ctx, {
    actor: approver,
    action: "agent.policy.update",
    targetType: "agentPolicy",
    targetId: p.policyKey,
    meta: { changedKeys, version, commandId: c._id },
  });
  return version;
}

/** Approved assignment of an existing policy to one device. The agent then fetches it (policy_change is also delivered). */
export async function applyPolicyAssign(ctx: MutationCtx, c: Doc<"mdmCommands">) {
  if (!c.deviceId) return;
  const key = (c.params as { policyKey: string }).policyKey;
  const now = Date.now();
  await ctx.db.patch(c.deviceId, { mdmPolicyKey: key, updatedAt: now });
  const ad = await activeAgentFor(ctx, c.deviceId);
  if (ad) await ctx.db.patch(ad._id, { policyKey: key, policyAssignedAt: now });
}
