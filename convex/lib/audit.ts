import type { MutationCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { SYSTEM, type Actor } from "./actor";

// Every write and every sensitive read is audited. `meta`: field NAMES and non-sensitive context only.
export async function audit(
  ctx: MutationCtx,
  e: {
    actor: Pick<Actor, "sub" | "name"> | typeof SYSTEM;
    action: string;
    targetType: string;
    targetId: string;
    deviceId?: Id<"devices">;
    meta?: Record<string, unknown>;
  },
) {
  await ctx.db.insert("auditLog", {
    actorSub: e.actor === SYSTEM ? SYSTEM : e.actor.sub,
    actorName: e.actor === SYSTEM ? undefined : e.actor.name,
    action: e.action,
    targetType: e.targetType,
    targetId: e.targetId,
    deviceId: e.deviceId,
    meta: e.meta,
    at: Date.now(),
  });
}
