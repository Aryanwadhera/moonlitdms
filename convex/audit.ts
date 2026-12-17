import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
import { vActor } from "./lib/actor";
import { LIMITS } from "./shared";

export const list = internalQuery({
  args: {
    actor: vActor,
    args: v.object({ deviceId: v.optional(v.id("devices")), cursor: v.optional(v.string()), limit: v.optional(v.number()) }),
  },
  handler: async (ctx, { args }) => {
    const numItems = Math.min(Math.max(Math.floor(args.limit ?? 50), 1), LIMITS.pageSize);
    const deviceId = args.deviceId;
    const base = ctx.db.query("auditLog");
    const q = deviceId ? base.withIndex("by_device", (x) => x.eq("deviceId", deviceId)) : base.withIndex("by_at");
    const res = await q.order("desc").paginate({ numItems, cursor: args.cursor ?? null });
    return {
      items: res.page.map((e) => ({
        _id: e._id,
        at: e.at,
        actorSub: e.actorSub,
        actorName: e.actorName,
        action: e.action,
        targetType: e.targetType,
        targetId: e.targetId,
        deviceId: e.deviceId,
        meta: e.meta,
      })),
      cursor: res.isDone ? undefined : res.continueCursor,
    };
  },
});
