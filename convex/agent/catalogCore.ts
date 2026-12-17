import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";

/**
 * Approved catalog_publish: the version becomes active. This is the only place an agentApps row is created, and where an
 * agent signing-cert change takes effect.
 */
export async function activateCatalogVersion(ctx: MutationCtx, c: Doc<"mdmCommands">, approver: { sub: string; name?: string }) {
  const { versionId } = (c.params ?? {}) as { versionId: string };
  const id = ctx.db.normalizeId("agentAppVersions", versionId);
  const ver = id ? await ctx.db.get(id) : null;
  if (!ver || ver.status !== "pending_approval") return;
  let app = await ctx.db.query("agentApps").withIndex("by_package", (q) => q.eq("packageName", ver.packageName)).first();
  if (!app) {
    const appId = await ctx.db.insert("agentApps", {
      packageName: ver.packageName,
      isAgent: ver.isAgent,
      signingCertSha256: ver.signingCertSha256,
      createdAt: Date.now(),
      createdBySub: c.requestedBySub,
    });
    app = (await ctx.db.get(appId))!;
  } else if (app.signingCertSha256 !== ver.signingCertSha256) {
    // A normal package never changes cert. This happens when two new-package uploads with different certs were both waiting.
    if (!ver.isAgent) fail("CONFLICT", "The signing certificate differs from the active versions of this package. Reject this request");
    await ctx.db.patch(app._id, { signingCertSha256: ver.signingCertSha256 });
  }
  await ctx.db.patch(ver._id, { status: "active", appId: app._id });
  await audit(ctx, {
    actor: approver,
    action: "agent.catalog.publish",
    targetType: "agentApp",
    targetId: app._id,
    meta: { packageName: ver.packageName, versionCode: ver.versionCode, isAgent: ver.isAgent },
  });
}

/** A catalog_publish that was rejected, cancelled or expired: drop the blob and the version. No app row is involved while nothing is active. */
export async function discardCatalogVersion(ctx: MutationCtx, c: Doc<"mdmCommands">) {
  const { versionId } = (c.params ?? {}) as { versionId?: string };
  const id = versionId ? ctx.db.normalizeId("agentAppVersions", versionId) : null;
  const ver = id ? await ctx.db.get(id) : null;
  if (!ver || ver.status !== "pending_approval") return;
  await ctx.storage.delete(ver.storageId);
  await ctx.db.delete(ver._id);
}
