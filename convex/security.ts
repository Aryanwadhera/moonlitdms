import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { fail } from "./lib/errors";

// Replay protection: each RPC token's jti may be used once. Rows are removed by the hourly cron after expiry.
export const consumeNonce = internalMutation({
  args: { jti: v.string(), expiresAt: v.number() },
  handler: async (ctx, { jti, expiresAt }) => {
    const seen = await ctx.db.query("requestNonces").withIndex("by_jti", (q) => q.eq("jti", jti)).first();
    if (seen) fail("CONFLICT", "Token already used");
    await ctx.db.insert("requestNonces", { jti, expiresAt });
  },
});
