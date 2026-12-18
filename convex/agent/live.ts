import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { ADMIN_ROLES } from "../shared";
import { vActor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { activeAgentFor, extendLive } from "./util";

// Live mode (docs/AGENT.md section 5): faster control while someone has the device page open.
export const LIVE_START_MS = 10 * 60 * 1000;
export const LIVE_COMMAND_MS = 3 * 60 * 1000;
const LIVE_AUDIT_MS = 10 * 60 * 1000;

/** mdm.live.start: safe tier, so portal or API key. Extends (never shortens) liveUntil; audited at most once per 10 minutes per device. */
export const start = internalMutation({
  args: { actor: vActor, args: v.object({ deviceId: v.id("devices") }) },
  handler: async (ctx, { actor, args }) => {
    if (!ADMIN_ROLES.some((r) => r === actor.role)) fail("FORBIDDEN", "Admin access required");
    const device = await ctx.db.get(args.deviceId);
    if (!device) fail("NOT_FOUND", "Device not found");
    if (device.status === "retired" || device.retiredAt !== undefined) fail("CONFLICT", "A retired device cannot be commanded");
    const ad = await activeAgentFor(ctx, device._id);
    if (!ad) fail("CONFLICT", "This device is not enrolled with Moonlit Agent");
    const now = Date.now();
    const liveUntil = await extendLive(ctx, ad, LIVE_START_MS, now);
    if (ad.liveAuditedAt === undefined || now - ad.liveAuditedAt >= LIVE_AUDIT_MS) {
      await ctx.db.patch(ad._id, { liveAuditedAt: now });
      await audit(ctx, { actor, action: "mdm.live.start", targetType: "device", targetId: device._id, deviceId: device._id, meta: { liveUntil, via: actor.via ?? null } });
    }
    return { liveUntil };
  },
});
