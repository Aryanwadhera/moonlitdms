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
    apps: { mode: "allowlist", allow: [], removeUnlisted: true },
    moonlitWallpaper: true,
  };
}

export const DEMO_AGENT_POLICY_KEY = "moonlit-demo-agent-v1";

/** Demo tablets: no Store Lock, the agent home is the app grid, any app may be installed. */
export function buildDemoPolicy(): Record<string, unknown> {
  return {
    apps: { mode: "open" },
    moonlitWallpaper: true,
    statusBarDisabled: false,
    keyguardDisabled: true,
    stayOnWhilePluggedIn: true,
    restrictions: ["no_factory_reset", "no_add_user", "no_install_unknown_sources"],
    heartbeatSeconds: 60,
    pollSeconds: 15,
  };
}

export const DEMO_LOCK_POLICY_KEY = "passport-demo-lock-v1";
export const DEMO_KIOSK_PACKAGE = "co.passportos.counter.demo";

/** Store Lock for the demo unit: identical to the store policy except the kiosk package is the Passport demo build. */
export function buildDemoLockPolicy(): Record<string, unknown> {
  const body = buildAgentPolicy();
  return { ...body, kiosk: { mode: "single_app", package: DEMO_KIOSK_PACKAGE } };
}

/** Inserts the default (Store Lock), the demo (open) and the demo Store Lock policy if missing. Idempotent. */
export async function ensureAgentPolicySeeded(ctx: MutationCtx): Promise<void> {
  const seeds: { key: string; displayName: string; body: Record<string, unknown> }[] = [
    { key: DEFAULT_AGENT_POLICY_KEY, displayName: "Passport kiosk (Moonlit Agent)", body: buildAgentPolicy() },
    { key: DEMO_AGENT_POLICY_KEY, displayName: "Demo (open)", body: buildDemoPolicy() },
    { key: DEMO_LOCK_POLICY_KEY, displayName: "Store Lock (Preview)", body: buildDemoLockPolicy() },
  ];
  for (const s of seeds) {
    const existing = await ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", s.key)).first();
    if (existing) continue;
    const fallbackUrl = (s.body.kiosk as { fallbackUrl?: string } | undefined)?.fallbackUrl; // deprecated: not in the seeds
    if (fallbackUrl !== undefined) assertKioskFallbackUrl(fallbackUrl);
    await ctx.db.insert("agentPolicies", { key: s.key, displayName: s.displayName, body: s.body, version: 1, updatedBySub: "system", updatedAt: Date.now() });
  }
}

/** The agent's live mode: raises liveUntil to at least now + ms, never lowers it. Returns the new value. */
export async function extendLive(ctx: MutationCtx, ad: Doc<"agentDevices">, ms: number, now = Date.now()): Promise<number> {
  const until = Math.max(ad.liveUntil ?? 0, now + ms);
  if (until !== ad.liveUntil) await ctx.db.patch(ad._id, { liveUntil: until });
  return until;
}
