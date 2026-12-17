import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type QueryCtx } from "../_generated/server";
import { vActor, type Actor } from "../lib/actor";
import { audit } from "../lib/audit";
import { b64decode, toHex } from "../lib/crypto";
import { fail } from "../lib/errors";
import { sha256HexOfBlob } from "../lib/sha256";
import { checkArgs } from "../lib/validate";
import { AGENT_PACKAGE, APPROVAL_WINDOW_MS } from "../mdm/catalog";
import { vChannel } from "./schema";

export const MAX_APK_BYTES = 100 * 1024 * 1024;
const UPLOAD_TTL_MS = 30 * 60 * 1000;
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

/** Accepts 64 hex characters or 43 base64url characters (a SHA-256) and returns lowercase hex. */
export function normalizeSha256(s: string, what: string): string {
  const t = s.trim();
  if (/^[0-9a-fA-F]{64}$/.test(t)) return t.toLowerCase();
  if (/^[A-Za-z0-9_-]{43}$/.test(t)) {
    try {
      const bytes = b64decode(t.replace(/-/g, "+").replace(/_/g, "/") + "=");
      if (bytes.length === 32) return toHex(bytes);
    } catch {
      /* fall through */
    }
  }
  return fail("VALIDATION", `${what} must be a SHA-256 as 64 hex characters or 43 base64url characters`);
}

function requirePortal(actor: Actor) {
  if (actor.via !== "portal") fail("FORBIDDEN", "Adding a new package or changing the agent signing certificate needs approval, which is only available from the MyMoonlit portal");
}

export const list = internalQuery({
  args: { actor: vActor, args: v.object({}) },
  handler: async (ctx) => {
    const apps = await ctx.db.query("agentApps").collect();
    const vview = (x: Doc<"agentAppVersions">) => ({
      versionCode: x.versionCode,
      versionName: x.versionName,
      sha256: x.sha256,
      signingCertSha256: x.signingCertSha256,
      size: x.size,
      channel: x.channel,
      status: x.status,
      createdAt: x.createdAt,
    });
    const items = [];
    for (const app of apps) {
      const versions = await ctx.db.query("agentAppVersions").withIndex("by_app", (q) => q.eq("appId", app._id)).collect();
      items.push({
        _id: app._id,
        packageName: app.packageName,
        isAgent: app.isAgent,
        signingCertSha256: app.signingCertSha256,
        versions: versions.sort((a, b) => b.versionCode - a.versionCode).map(vview),
      });
    }
    // Versions of packages that have no app row yet (nothing activated): only visible here and in the approvals queue.
    const byPkg = new Map<string, { packageName: string; isAgent: boolean; versions: ReturnType<typeof vview>[] }>();
    const pend = await ctx.db.query("agentAppVersions").collect();
    for (const x of pend.filter((r) => r.appId === undefined).sort((a, b) => b.versionCode - a.versionCode)) {
      const g = byPkg.get(x.packageName) ?? { packageName: x.packageName, isAgent: x.isAgent, versions: [] };
      g.versions.push(vview(x));
      byPkg.set(x.packageName, g);
    }
    return { items, pendingPackages: [...byPkg.values()] };
  },
});

export const createUpload = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      packageName: v.string(),
      versionCode: v.number(),
      versionName: v.string(),
      sha256: v.string(),
      signingCertSha256: v.string(),
      isAgent: v.optional(v.boolean()),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args);
    const packageName = args.packageName.trim();
    if (!PACKAGE_RE.test(packageName) || packageName.length > 200) fail("VALIDATION", "packageName is not a valid Android package name");
    if (!Number.isInteger(args.versionCode) || args.versionCode < 1 || args.versionCode > 2 ** 31 - 1) fail("VALIDATION", "versionCode must be a positive whole number");
    const versionName = args.versionName.trim();
    if (!versionName || versionName.length > 60) fail("VALIDATION", "versionName is required (up to 60 characters)");
    const isAgent = args.isAgent ?? packageName === AGENT_PACKAGE;
    if (isAgent !== (packageName === AGENT_PACKAGE)) fail("VALIDATION", `Only ${AGENT_PACKAGE} is the agent (isAgent)`);
    const sha256 = normalizeSha256(args.sha256, "sha256");
    const signingCertSha256 = normalizeSha256(args.signingCertSha256, "signingCertSha256");
    const dup = await ctx.db.query("agentAppVersions").withIndex("by_package", (q) => q.eq("packageName", packageName).eq("versionCode", args.versionCode)).first();
    if (dup) fail("CONFLICT", "That version code already exists for this package");
    const now = Date.now();
    const uploadId = await ctx.db.insert("agentUploads", {
      packageName,
      versionCode: args.versionCode,
      versionName,
      sha256,
      signingCertSha256,
      isAgent,
      createdBySub: actor.sub,
      createdAt: now,
      expiresAt: now + UPLOAD_TTL_MS,
    });
    const uploadUrl = await ctx.storage.generateUploadUrl();
    await audit(ctx, { actor, action: "agent.catalog.createUpload", targetType: "agentUpload", targetId: uploadId, meta: { packageName, versionCode: args.versionCode, isAgent } });
    return { uploadId, uploadUrl, expiresAt: now + UPLOAD_TTL_MS, maxBytes: MAX_APK_BYTES };
  },
});

type Upload = Pick<Doc<"agentUploads">, "packageName" | "signingCertSha256" | "isAgent">;

/**
 * What an upload needs. The agentApps row exists only once a version was activated, so "no app" means "nothing active":
 * the package is new and needs approval, no matter how many versions are already waiting. A cert that differs from the
 * active versions' cert is refused for normal packages and needs approval for the agent.
 */
async function classifyUpload(ctx: QueryCtx, up: Upload) {
  const app = await ctx.db.query("agentApps").withIndex("by_package", (q) => q.eq("packageName", up.packageName)).first();
  if (!app) return { app: null, newPackage: true, certChange: false, refuse: false };
  const certChange = app.signingCertSha256 !== up.signingCertSha256;
  return { app, newPackage: false, certChange, refuse: certChange && !app.isAgent };
}

type Pre =
  | { ok: true; needsApproval: boolean; sha256: string }
  | { ok: false; code: "CONFLICT" | "VALIDATION"; message: string };

// Decides what finalize may do with this upload, before the blob is read.
export const loadUpload = internalQuery({
  args: { uploadId: v.id("agentUploads"), storageId: v.id("_storage") },
  handler: async (ctx, a): Promise<Pre> => {
    const up = await ctx.db.get(a.uploadId);
    if (!up) return fail("NOT_FOUND", "Upload not found");
    if (up.usedAt !== undefined) return fail("CONFLICT", "This upload was already finalized");
    if (Date.now() > up.expiresAt) return fail("CONFLICT", "This upload expired. Start again");
    const used = await ctx.db.query("agentAppVersions").withIndex("by_storage", (q) => q.eq("storageId", a.storageId)).first();
    if (used) return fail("CONFLICT", "That file is already part of the catalog");
    const c = await classifyUpload(ctx, up);
    if (c.refuse) return { ok: false, code: "CONFLICT", message: "The signing certificate differs from earlier versions of this package" };
    return { ok: true, needsApproval: c.newPackage || c.certChange, sha256: up.sha256 };
  },
});

export const discardUpload = internalMutation({
  args: { actor: vActor, uploadId: v.id("agentUploads"), storageId: v.id("_storage"), reason: v.string() },
  handler: async (ctx, a) => {
    const used = await ctx.db.query("agentAppVersions").withIndex("by_storage", (q) => q.eq("storageId", a.storageId)).first();
    if (used) return; // never delete a blob that a catalog version points at
    await ctx.storage.delete(a.storageId);
    const up = await ctx.db.get(a.uploadId);
    if (up && up.usedAt === undefined) await ctx.db.patch(up._id, { usedAt: Date.now() });
    await audit(ctx, { actor: a.actor, action: "agent.catalog.reject", targetType: "agentUpload", targetId: a.uploadId, meta: { reason: a.reason } });
  },
});

export const commitVersion = internalMutation({
  args: { actor: vActor, uploadId: v.id("agentUploads"), storageId: v.id("_storage"), size: v.number() },
  handler: async (ctx, a) => {
    const up = await ctx.db.get(a.uploadId);
    if (!up || up.usedAt !== undefined) return fail("CONFLICT", "This upload was already finalized");
    const now = Date.now();
    const { app, newPackage, certChange, refuse } = await classifyUpload(ctx, up);
    if (refuse) return fail("CONFLICT", "The signing certificate differs from earlier versions of this package");
    const needsApproval = newPackage || certChange;
    if (needsApproval) requirePortal(a.actor);
    const dup = await ctx.db.query("agentAppVersions").withIndex("by_package", (q) => q.eq("packageName", up.packageName).eq("versionCode", up.versionCode)).first();
    if (dup) return fail("CONFLICT", "That version code already exists for this package");
    // No agentApps row is created here: only an approved activation creates one.
    const versionId = await ctx.db.insert("agentAppVersions", {
      appId: app?._id,
      packageName: up.packageName,
      versionCode: up.versionCode,
      versionName: up.versionName,
      sha256: up.sha256,
      signingCertSha256: up.signingCertSha256,
      storageId: a.storageId,
      size: a.size,
      channel: "test",
      isAgent: up.isAgent,
      status: needsApproval ? "pending_approval" : "active",
      uploadedBySub: a.actor.sub,
      createdAt: now,
    });
    await ctx.db.patch(up._id, { usedAt: now });
    await audit(ctx, {
      actor: a.actor,
      action: "agent.catalog.finalize",
      targetType: "agentAppVersion",
      targetId: versionId,
      meta: { packageName: up.packageName, versionCode: up.versionCode, isAgent: up.isAgent, newPackage, certChange, needsApproval },
    });
    if (!needsApproval) return { versionId, appId: app?._id, status: "active" as const };
    const approvalDeadline = now + APPROVAL_WINDOW_MS;
    const commandId = await ctx.db.insert("mdmCommands", {
      type: "catalog_publish",
      tier: "destructive",
      targetKey: up.packageName,
      reason: newPackage ? `New package ${up.packageName}` : `Signing certificate change for ${up.packageName}`,
      params: { versionId, packageName: up.packageName, versionCode: up.versionCode, newPackage, certChange },
      requestedBySub: a.actor.sub,
      requestedByName: a.actor.name,
      requestedByRole: a.actor.role,
      requestedAt: now,
      via: a.actor.via,
      status: "awaiting_approval",
      approvalDeadline,
    });
    await audit(ctx, {
      actor: a.actor,
      action: "mdm.command.request",
      targetType: "mdmCommand",
      targetId: commandId,
      meta: { type: "catalog_publish", tier: "destructive", packageName: up.packageName, newPackage, certChange },
    });
    return { versionId, appId: app?._id, status: "pending_approval" as const, commandId, approvalDeadline };
  },
});

// Re-hashes the stored blob (streaming, so a 100 MB APK never sits in memory) and only then adds it to the catalog.
export const finalize = internalAction({
  args: { actor: vActor, args: v.object({ uploadId: v.id("agentUploads"), storageId: v.id("_storage") }) },
  handler: async (ctx, { actor, args }): Promise<{ versionId: Id<"agentAppVersions">; appId?: Id<"agentApps">; status: "active" | "pending_approval"; commandId?: Id<"mdmCommands">; approvalDeadline?: number }> => {
    const discard = (reason: string) => ctx.runMutation(internal.agent.catalog.discardUpload, { actor, uploadId: args.uploadId, storageId: args.storageId, reason });
    const pre: Pre = await ctx.runQuery(internal.agent.catalog.loadUpload, args);
    if (!pre.ok) {
      await discard(pre.message);
      return fail(pre.code, pre.message);
    }
    if (pre.needsApproval && actor.via !== "portal") {
      await discard("needs portal approval");
      return fail("FORBIDDEN", "Adding a new package or changing the agent signing certificate needs approval, which is only available from the MyMoonlit portal");
    }
    const blob = await ctx.storage.get(args.storageId);
    if (!blob) return fail("NOT_FOUND", "The uploaded file was not found. Upload it again");
    if (blob.size > MAX_APK_BYTES) {
      await discard("too large");
      return fail("VALIDATION", "The APK is larger than 100 MB");
    }
    const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    if (!(head[0] === 0x50 && head[1] === 0x4b && head[2] === 3 && head[3] === 4)) {
      await discard("not an APK");
      return fail("VALIDATION", "The file is not an APK (zip archive)");
    }
    const actual = await sha256HexOfBlob(blob);
    if (actual !== pre.sha256) {
      await discard("sha256 mismatch");
      return fail("VALIDATION", "The SHA-256 of the uploaded file does not match the declared value");
    }
    return ctx.runMutation(internal.agent.catalog.commitVersion, { actor, uploadId: args.uploadId, storageId: args.storageId, size: blob.size });
  },
});

// Releasing a version of a catalog app is standard (no second person). A version waiting for approval cannot be released.
// A version is addressed by appId (apps with an active version) or by packageName (also covers versions of a new package).
export const setRelease = internalMutation({
  args: {
    actor: vActor,
    args: v.object({ appId: v.optional(v.id("agentApps")), packageName: v.optional(v.string()), versionCode: v.number(), channel: vChannel }),
  },
  handler: async (ctx, { actor, args }) => {
    if (!args.appId && !args.packageName) fail("VALIDATION", "appId or packageName is required");
    const app = args.appId ? await ctx.db.get(args.appId) : null;
    if (args.appId && !app) fail("NOT_FOUND", "App not found");
    const packageName = app?.packageName ?? args.packageName!;
    const ver = await ctx.db.query("agentAppVersions").withIndex("by_package", (q) => q.eq("packageName", packageName).eq("versionCode", args.versionCode)).first();
    if (!ver) fail("NOT_FOUND", "Version not found");
    if (ver.status !== "active" || !ver.appId) fail("CONFLICT", "This version is waiting for approval");
    if (args.channel === "stable") {
      const all = await ctx.db.query("agentAppVersions").withIndex("by_app", (q) => q.eq("appId", ver.appId)).collect();
      for (const o of all) if (o._id !== ver._id && o.channel === "stable") await ctx.db.patch(o._id, { channel: "test" });
    }
    await ctx.db.patch(ver._id, { channel: args.channel });
    await audit(ctx, {
      actor,
      action: "agent.catalog.setRelease",
      targetType: "agentApp",
      targetId: ver.appId,
      meta: { packageName: ver.packageName, versionCode: ver.versionCode, channel: args.channel },
    });
    return { ok: true };
  },
});
