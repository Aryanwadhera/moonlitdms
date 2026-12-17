import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { audit } from "../lib/audit";

/** Approved catalog_publish: the version becomes active, and an agent signing-cert change takes effect. */
export async function activateCatalogVersion(ctx: MutationCtx, c: Doc<"mdmCommands">, approver: { sub: string; name?: string }) {
  const { versionId } = (c.params ?? {}) as { versionId: string };
  const id = ctx.db.normalizeId("agentAppVersions", versionId);
  const ver = id ? await ctx.db.get(id) : null;
  if (!ver) return;
  await ctx.db.patch(ver._id, { status: "active" });
  const app = await ctx.db.get(ver.appId);
  if (app && app.signingCertSha256 !== ver.signingCertSha256) await ctx.db.patch(app._id, { signingCertSha256: ver.signingCertSha256 });
  await audit(ctx, {
    actor: approver,
    action: "agent.catalog.publish",
    targetType: "agentApp",
    targetId: ver.appId,
    meta: { packageName: ver.packageName, versionCode: ver.versionCode, isAgent: ver.isAgent },
  });
}

/** A catalog_publish that was rejected, cancelled or expired: drop the blob and the version (and the app if it has no other version). */
export async function discardCatalogVersion(ctx: MutationCtx, c: Doc<"mdmCommands">) {
  const { versionId } = (c.params ?? {}) as { versionId?: string };
  const id = versionId ? ctx.db.normalizeId("agentAppVersions", versionId) : null;
  const ver = id ? await ctx.db.get(id) : null;
  if (!ver || ver.status !== "pending_approval") return;
  await ctx.storage.delete(ver.storageId);
  await ctx.db.delete(ver._id);
  const others = await ctx.db.query("agentAppVersions").withIndex("by_app", (q) => q.eq("appId", ver.appId)).first();
  if (!others) await ctx.db.delete(ver.appId);
}
