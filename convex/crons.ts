import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { audit } from "./lib/audit";
import { SYSTEM } from "./lib/actor";

const BATCH = 500;
const FILE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Expired request nonces and file tickets are no longer needed (replay is blocked by exp anyway).
export const cleanupExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const nonces = await ctx.db.query("requestNonces").withIndex("by_expires", (q) => q.lt("expiresAt", now)).take(BATCH);
    for (const n of nonces) await ctx.db.delete(n._id);
    const tickets = await ctx.db.query("fileTickets").withIndex("by_expires", (q) => q.lt("expiresAt", now)).take(BATCH);
    for (const t of tickets) await ctx.db.delete(t._id);
    const rates = await ctx.db.query("apiKeyRates").withIndex("by_window", (q) => q.lt("windowStart", now - 10 * 60 * 1000)).take(BATCH);
    for (const r of rates) await ctx.db.delete(r._id);
    return { nonces: nonces.length, tickets: tickets.length, rates: rates.length };
  },
});

// Soft-deleted files are purged (blob and row) 30 days after deletion.
export const purgeDeletedFiles = internalMutation({
  args: {},
  handler: async (ctx) => {
    const cutoff = Date.now() - FILE_RETENTION_MS;
    const files = await ctx.db
      .query("deviceFiles")
      .withIndex("by_deleted", (q) => q.gte("deletedAt", 0).lt("deletedAt", cutoff))
      .take(BATCH);
    for (const f of files) {
      await ctx.storage.delete(f.storageId);
      await ctx.db.delete(f._id);
      await audit(ctx, { actor: SYSTEM, action: "file.purge", targetType: "file", targetId: f._id, deviceId: f.deviceId, meta: { kind: f.kind } });
    }
    return { purged: files.length };
  },
});

// Active insurance whose end date has passed becomes expired.
export const expireInsurance = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db
      .query("deviceInsurance")
      .withIndex("by_status_end", (q) => q.eq("status", "active").gte("endDate", 0).lt("endDate", now))
      .take(BATCH);
    let expired = 0;
    for (const r of rows) {
      if (r.endDate === undefined) continue; // rows without an end date never expire
      await ctx.db.patch(r._id, { status: "expired", updatedAt: now });
      await audit(ctx, { actor: SYSTEM, action: "insurance.expire", targetType: "insurance", targetId: r._id, deviceId: r.deviceId });
      expired++;
    }
    return { expired };
  },
});

const crons = cronJobs();
crons.interval("cleanup expired nonces and tickets", { hours: 1 }, internal.crons.cleanupExpired);
crons.daily("purge deleted files", { hourUTC: 3, minuteUTC: 0 }, internal.crons.purgeDeletedFiles);
crons.daily("expire insurance", { hourUTC: 3, minuteUTC: 30 }, internal.crons.expireInsurance);
crons.interval("mdm reconcile", { minutes: 15 }, internal.mdm.sync.reconcile, {});
crons.interval("agent settle wipes", { minutes: 5 }, internal.agent.core.settleWipes, {});
crons.interval("mdm expire commands", { minutes: 10 }, internal.mdm.commands.expireStale, {});
export default crons;
