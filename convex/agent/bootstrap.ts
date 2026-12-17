import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalMutation, type QueryCtx } from "../_generated/server";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { sha256HexOfBlob } from "../lib/sha256";
import { AGENT_PACKAGE } from "../mdm/catalog";

/**
 * One-time bootstrap of the very first Moonlit Agent release into an empty catalog.
 *
 * The normal path (agent.catalog.createUpload → finalize → approval) needs a second admin in the MyMoonlit portal, which a
 * brand-new deployment cannot have done yet. These functions are internal only: they can be run solely by someone holding
 * the Convex deployment's admin credentials (`npx convex run`), and they refuse to do anything once ANY agent app exists.
 * Every later agent version, and any signing-certificate change, goes through the two-person approval flow.
 */

async function agentExists(ctx: QueryCtx) {
  const app = await ctx.db.query("agentApps").withIndex("by_package", (q) => q.eq("packageName", AGENT_PACKAGE)).first();
  return app !== null;
}

export const uploadUrl = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (await agentExists(ctx)) fail("CONFLICT", "The catalog already has an agent; use the portal and approvals");
    return await ctx.storage.generateUploadUrl();
  },
});

export const commit = internalMutation({
  args: {
    storageId: v.id("_storage"),
    size: v.number(),
    versionCode: v.number(),
    versionName: v.string(),
    sha256: v.string(),
    signingCertSha256: v.string(),
    operator: v.string(),
  },
  handler: async (ctx, a) => {
    if (await agentExists(ctx)) fail("CONFLICT", "The catalog already has an agent; use the portal and approvals");
    const now = Date.now();
    const sub = `operator:${a.operator}`;
    const appId = await ctx.db.insert("agentApps", {
      packageName: AGENT_PACKAGE,
      isAgent: true,
      signingCertSha256: a.signingCertSha256,
      createdAt: now,
      createdBySub: sub,
    });
    const versionId = await ctx.db.insert("agentAppVersions", {
      appId,
      packageName: AGENT_PACKAGE,
      versionCode: a.versionCode,
      versionName: a.versionName,
      sha256: a.sha256,
      signingCertSha256: a.signingCertSha256,
      storageId: a.storageId,
      size: a.size,
      channel: "stable",
      isAgent: true,
      status: "active",
      uploadedBySub: sub,
      createdAt: now,
    });
    await audit(ctx, {
      actor: { sub, name: a.operator },
      action: "agent.catalog.bootstrap",
      targetType: "agentApp",
      targetId: appId,
      meta: { packageName: AGENT_PACKAGE, versionCode: a.versionCode, channel: "stable" },
    });
    return { appId, versionId };
  },
});

const HEX64 = /^[0-9a-f]{64}$/;

export const release = internalAction({
  args: {
    storageId: v.id("_storage"),
    versionCode: v.number(),
    versionName: v.string(),
    sha256: v.string(),
    signingCertSha256: v.string(),
    operator: v.string(),
  },
  handler: async (ctx, a): Promise<{ appId: Id<"agentApps">; versionId: Id<"agentAppVersions"> }> => {
    const sha256 = a.sha256.toLowerCase();
    const cert = a.signingCertSha256.toLowerCase().replace(/:/g, "");
    if (!HEX64.test(sha256) || !HEX64.test(cert)) fail("VALIDATION", "sha256 and signingCertSha256 must be 64 hex characters");
    if (!Number.isInteger(a.versionCode) || a.versionCode < 1) fail("VALIDATION", "versionCode must be a positive whole number");
    if (!a.operator.trim()) fail("VALIDATION", "operator is required");
    const blob = await ctx.storage.get(a.storageId);
    if (!blob) fail("NOT_FOUND", "Uploaded file not found");
    const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    if (!(head[0] === 0x50 && head[1] === 0x4b && head[2] === 3 && head[3] === 4)) fail("VALIDATION", "The file is not an APK");
    const actual = await sha256HexOfBlob(blob);
    if (actual !== sha256) {
      await ctx.storage.delete(a.storageId);
      fail("VALIDATION", "SHA-256 of the uploaded file does not match");
    }
    return await ctx.runMutation(internal.agent.bootstrap.commit, {
      storageId: a.storageId,
      size: blob.size,
      versionCode: a.versionCode,
      versionName: a.versionName,
      sha256,
      signingCertSha256: cert,
      operator: a.operator.trim(),
    });
  },
});
