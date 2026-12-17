import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { vActor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { DEFAULT_POLICY_KEY, ensurePolicySeeded } from "./policies";
import { getProvider, providerName } from "./provider";
import { connectedEnterprise, getSettings, viaProvider } from "./util";
import { processEnv } from "./env";

export function assertCallbackOnOrigin(callbackUrl: string, origin: string | undefined) {
  if (!origin) fail("INTERNAL", "MYMOONLIT_ORIGIN is not configured");
  let ok = false;
  try {
    ok = new URL(callbackUrl).origin === new URL(origin).origin;
  } catch {
    ok = false;
  }
  if (!ok) fail("VALIDATION", "callbackUrl must be on the MyMoonlit origin");
}

export const readSettings = internalQuery({
  args: {},
  handler: async (ctx) => {
    const s = await getSettings(ctx);
    return s ? { _id: s._id, enterpriseName: s.enterpriseName, signupUrlName: s.signupUrlName, connected: !!connectedEnterprise(s) } : null;
  },
});

export const saveSignup = internalMutation({
  args: { actor: vActor, signupUrlName: v.string() },
  handler: async (ctx, a) => {
    const provider = providerName();
    // The fake needs no stored signup state, and a stored row would count as "connected".
    if (provider === "fake") return;
    const s = await getSettings(ctx);
    if (s) await ctx.db.patch(s._id, { signupUrlName: a.signupUrlName });
    else await ctx.db.insert("mdmSettings", { provider, signupUrlName: a.signupUrlName });
    await audit(ctx, { actor: a.actor, action: "mdm.connect.start", targetType: "mdmSettings", targetId: provider });
  },
});

export const saveEnterprise = internalMutation({
  args: { actor: vActor, enterpriseName: v.string() },
  handler: async (ctx, a) => {
    const provider = providerName();
    const s = await getSettings(ctx);
    const patch = { enterpriseName: a.enterpriseName, signupUrlName: undefined, connectedAt: Date.now(), connectedBySub: a.actor.sub };
    if (s) await ctx.db.patch(s._id, patch);
    else await ctx.db.insert("mdmSettings", { provider, ...patch });
    await ensurePolicySeeded(ctx);
    await audit(ctx, { actor: a.actor, action: "mdm.connect.finish", targetType: "mdmSettings", targetId: provider, meta: { enterpriseName: a.enterpriseName } });
  },
});

export const start = internalAction({
  args: { actor: vActor, args: v.object({ callbackUrl: v.string(), reconnect: v.optional(v.boolean()) }) },
  handler: async (ctx, { actor, args }): Promise<{ signupUrl: string }> => {
    const cur: { connected: boolean } | null = await ctx.runQuery(internal.mdm.connect.readSettings, {});
    if (cur?.connected && args.reconnect !== true) fail("CONFLICT", "MDM is already connected. Pass reconnect: true to connect a different enterprise.");
    assertCallbackOnOrigin(args.callbackUrl, processEnv().MYMOONLIT_ORIGIN);
    const { signupUrl, signupUrlName } = await viaProvider(() => getProvider().createSignupUrl({ callbackUrl: args.callbackUrl }));
    await ctx.runMutation(internal.mdm.connect.saveSignup, { actor, signupUrlName });
    return { signupUrl };
  },
});

export const finish = internalAction({
  args: { actor: vActor, args: v.object({ enterpriseToken: v.string(), reconnect: v.optional(v.boolean()) }) },
  handler: async (ctx, { actor, args }): Promise<{ enterpriseName: string }> => {
    const provider = providerName();
    const s: { signupUrlName?: string; connected: boolean } | null = await ctx.runQuery(internal.mdm.connect.readSettings, {});
    if (!args.enterpriseToken.trim()) fail("VALIDATION", "enterpriseToken is required");
    if (s?.connected && args.reconnect !== true) fail("CONFLICT", "MDM is already connected. Pass reconnect: true to connect a different enterprise.");
    // The fake provider accepts any signup name; amapi needs the one stored by connect.start.
    const signupUrlName = s?.signupUrlName ?? (provider === "fake" ? "signupUrls/fake0001" : undefined);
    if (!signupUrlName) fail("BAD_REQUEST", "Start the connection first (mdm.connect.start)");
    const { enterpriseName } = await viaProvider(() =>
      getProvider().createEnterprise({ signupUrlName, enterpriseToken: args.enterpriseToken }),
    );
    await ctx.runMutation(internal.mdm.connect.saveEnterprise, { actor, enterpriseName });
    // Push the default policy so enrollment works right after connecting. Best effort: enroll.create retries it.
    try {
      const pol: { body: Record<string, unknown> } | null = await ctx.runQuery(internal.mdm.policies.getBody, { key: DEFAULT_POLICY_KEY });
      if (pol) {
        const { providerName } = await getProvider().upsertPolicy({ enterpriseName, policyKey: DEFAULT_POLICY_KEY, body: pol.body });
        await ctx.runMutation(internal.mdm.policies.markSynced, { key: DEFAULT_POLICY_KEY, providerName });
      }
    } catch {
      /* surfaced later by enroll.create */
    }
    return { enterpriseName };
  },
});
