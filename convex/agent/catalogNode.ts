"use node";

// agent.catalog.finalize runs in Convex's Node runtime: an APK can be up to 100 MB, and the default runtime's 64 MB memory
// limit is too small to read one (a 67 MB Passport OS build failed there). The blob is hashed as a stream with node:crypto.
import { createHash } from "node:crypto";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction } from "../_generated/server";
import { vActor } from "../lib/actor";
import { fail } from "../lib/errors";
import { MAX_APK_BYTES, type Pre } from "./catalog";

async function sha256HexOfBlobNode(blob: Blob): Promise<string> {
  const h = createHash("sha256");
  const reader = blob.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    h.update(value);
  }
  return h.digest("hex");
}

// Re-hashes the stored blob and only then adds it to the catalog.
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
    const actual = await sha256HexOfBlobNode(blob);
    if (actual !== pre.sha256) {
      await discard("sha256 mismatch");
      return fail("VALIDATION", "The SHA-256 of the uploaded file does not match the declared value");
    }
    return ctx.runMutation(internal.agent.catalog.commitVersion, { actor, uploadId: args.uploadId, storageId: args.storageId, size: blob.size });
  },
});
