import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { assertKioskFallbackUrl } from "./pin";

type Ctx = QueryCtx | MutationCtx;

/** The live (non-revoked) agent registration of a device, if any. */
export async function activeAgentFor(ctx: Ctx, deviceId: Id<"devices">): Promise<Doc<"agentDevices"> | null> {
  const rows = await ctx.db.query("agentDevices").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).collect();
  return rows.find((r) => r.revokedAt === undefined) ?? null;
}

/** Closes every live agent key of a device (release, wipe, re-enrollment). Returns how many were revoked. */
export async function revokeAgentsFor(ctx: MutationCtx, deviceId: Id<"devices">, now: number): Promise<number> {
  const rows = await ctx.db.query("agentDevices").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).collect();
  let n = 0;
  for (const r of rows) {
    if (r.revokedAt === undefined) {
      await ctx.db.patch(r._id, { revokedAt: now });
      n += 1;
    }
  }
  return n;
}

export const DEFAULT_AGENT_POLICY_KEY = "passport-kiosk-agent-v1";
export const DEFAULT_KIOSK_PACKAGE = "co.passportos.counter";

/** docs/AGENT.md section 7. The agent applies this JSON itself. `requiredApps` starts empty: catalog app ids do not exist yet. */
export function buildAgentPolicy(): Record<string, unknown> {
  return {
    kiosk: { mode: "single_app", package: DEFAULT_KIOSK_PACKAGE },
    requiredApps: [],
    restrictions: [
      "no_factory_reset",
      "no_safe_boot",
      "no_usb_file_transfer",
      "no_add_user",
      "no_debugging",
      "no_install_unknown_sources",
      "no_config_date_time",
    ],
    keyguardDisabled: true,
    statusBarDisabled: true,
    stayOnWhilePluggedIn: true,
    systemUpdate: { type: "windowed", startMinutes: 120, endMinutes: 300 },
    reportLocation: false,
    heartbeatSeconds: 60,
    pollSeconds: 15,
  };
}

/** Inserts passport-kiosk-agent-v1 if missing. Idempotent. */
export async function ensureAgentPolicySeeded(ctx: MutationCtx): Promise<void> {
  const existing = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", DEFAULT_AGENT_POLICY_KEY)).first();
  if (existing) return;
  const body = buildAgentPolicy();
  const fallbackUrl = (body.kiosk as { fallbackUrl?: string }).fallbackUrl; // deprecated: not in the default seed
  if (fallbackUrl !== undefined) assertKioskFallbackUrl(fallbackUrl);
  await ctx.db.insert("agentPolicies", {
    key: DEFAULT_AGENT_POLICY_KEY,
    displayName: "Passport kiosk (Moonlit Agent)",
    body,
    version: 1,
    updatedBySub: "system",
    updatedAt: Date.now(),
  });
}
