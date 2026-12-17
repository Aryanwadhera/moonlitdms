import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { httpAction, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { vActor } from "./lib/actor";
import { audit } from "./lib/audit";
import { decryptBytes, encryptBytes } from "./lib/crypto";
import { fail } from "./lib/errors";
import { errorResponse, jsonResponse } from "./lib/http";
import { issueTicket, verifyTicket } from "./lib/tickets";
import { checkArgs } from "./lib/validate";
import { FILE_MIME_ALLOWLIST, LIMITS, vFileKind, vFileOwnerType } from "./shared";

const DOWNLOAD_TTL_MS = 60 * 1000;

// ---------- RPC: tickets and delete ----------

// The owner row must exist and belong to the same device as the file.
async function assertOwner(ctx: QueryCtx, deviceId: Id<"devices">, ownerType: Doc<"deviceFiles">["ownerType"], ownerId: string) {
  const bad = () => fail("VALIDATION", "File owner does not exist on this device");
  if (ownerType === "device") {
    if (ownerId !== deviceId) bad();
    return;
  }
  const table = { insurance: "deviceInsurance", claim: "insuranceClaims", connection: "deviceConnections" }[ownerType] as
    | "deviceInsurance"
    | "insuranceClaims"
    | "deviceConnections";
  const id = ctx.db.normalizeId(table, ownerId);
  const row = id ? await ctx.db.get(id) : null;
  if (!row || row.deviceId !== deviceId) bad();
}

const FILE_NAME_INPUT_MAX = 1000;
const FILE_NAME_MAX = 200;

/** Accepts up to 1000 characters and stores at most 200, keeping the extension. */
export function storedFileName(raw: string): string {
  const name = raw.trim();
  if (!name) fail("VALIDATION", "File name is required");
  if (name.length > FILE_NAME_INPUT_MAX) fail("VALIDATION", `File name must be at most ${FILE_NAME_INPUT_MAX} characters`);
  if (name.length <= FILE_NAME_MAX) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : "";
  return name.slice(0, FILE_NAME_MAX - ext.length) + ext;
}

export const createUploadTicket = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      deviceId: v.id("devices"),
      ownerType: vFileOwnerType,
      ownerId: v.string(),
      kind: vFileKind,
      fileName: v.string(),
      mime: v.string(),
      size: v.number(),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    checkArgs(args);
    if (!(await ctx.db.get(args.deviceId))) fail("NOT_FOUND", "Device not found");
    const mime = args.mime.trim().toLowerCase();
    if (!(FILE_MIME_ALLOWLIST as readonly string[]).includes(mime)) fail("VALIDATION", "This file type is not allowed");
    if (!Number.isInteger(args.size) || args.size < 1 || args.size > LIMITS.fileBytes) {
      fail("VALIDATION", `File size must be between 1 byte and ${LIMITS.fileBytes / 1024 / 1024} MB`);
    }
    const fileName = storedFileName(args.fileName);
    await assertOwner(ctx, args.deviceId, args.ownerType, args.ownerId);

    const site = process.env.CONVEX_SITE_URL;
    if (!site) fail("INTERNAL", "Server is not configured");
    const { token, expiresAt } = await issueTicket(ctx, {
      purpose: "upload",
      ttlMs: LIMITS.fileTicketTtlMs,
      actor,
      pending: { ...args, fileName, mime },
    });
    return { uploadUrl: `${site}/files/upload?t=${token}`, expiresAt };
  },
});

export const createDownloadTicket = internalMutation({
  args: {
    actor: vActor,
    args: v.object({ fileId: v.id("deviceFiles"), disposition: v.optional(v.union(v.literal("inline"), v.literal("attachment"))) }),
  },
  handler: async (ctx, { actor, args }) => {
    const file = await ctx.db.get(args.fileId);
    if (!file || file.deletedAt) fail("NOT_FOUND", "File not found");
    const site = process.env.CONVEX_SITE_URL;
    if (!site) fail("INTERNAL", "Server is not configured");
    const { token, expiresAt } = await issueTicket(ctx, {
      purpose: "download",
      ttlMs: DOWNLOAD_TTL_MS,
      actor,
      fileId: file._id,
      disposition: args.disposition ?? "attachment",
    });
    await audit(ctx, {
      actor,
      action: "file.download",
      targetType: "file",
      targetId: file._id,
      deviceId: file.deviceId,
      meta: { kind: file.kind, disposition: args.disposition ?? "attachment" },
    });
    return { url: `${site}/files/download?t=${token}`, expiresAt };
  },
});

// Soft delete: the blob stays for 30 days, then crons.purgeDeletedFiles removes it.
export const remove = internalMutation({
  args: { actor: vActor, args: v.object({ fileId: v.id("deviceFiles") }) },
  handler: async (ctx, { actor, args }) => {
    const file = await ctx.db.get(args.fileId);
    if (!file || file.deletedAt) fail("NOT_FOUND", "File not found");
    await ctx.db.patch(file._id, { deletedAt: Date.now() });
    await audit(ctx, { actor, action: "file.delete", targetType: "file", targetId: file._id, deviceId: file.deviceId, meta: { kind: file.kind } });
    return { ok: true };
  },
});

// ---------- ticket redemption (internal helpers for the HTTP routes) ----------

export const redeemTicket = internalMutation({
  args: { jti: v.string(), purpose: v.union(v.literal("upload"), v.literal("download")) },
  handler: async (ctx, { jti, purpose }) => {
    const t = await ctx.db.query("fileTickets").withIndex("by_jti", (q) => q.eq("jti", jti)).first();
    if (!t || t.purpose !== purpose || t.usedAt || t.expiresAt < Date.now()) fail("UNAUTHENTICATED", "This link is invalid or has expired");
    await ctx.db.patch(t._id, { usedAt: Date.now() });
    return t;
  },
});

// Read-only check of an upload ticket (no state change). The ticket is only spent by redeemTicket.
export const peekUploadTicket = internalQuery({
  args: { jti: v.string() },
  handler: async (ctx, { jti }) => {
    const t = await ctx.db.query("fileTickets").withIndex("by_jti", (q) => q.eq("jti", jti)).first();
    if (!t || t.purpose !== "upload" || t.usedAt || t.expiresAt < Date.now()) fail("UNAUTHENTICATED", "This link is invalid or has expired");
    if (!t.pending) fail("INTERNAL", "Ticket is missing upload details");
    return { mime: t.pending.mime, size: t.pending.size };
  },
});

export const recordUpload = internalMutation({
  args: { jti: v.string(), storageId: v.id("_storage"), iv: v.string(), keyVersion: v.number() },
  handler: async (ctx, a) => {
    const t = await ctx.db.query("fileTickets").withIndex("by_jti", (q) => q.eq("jti", a.jti)).first();
    if (!t?.pending) fail("INTERNAL", "Ticket is missing upload details");
    const p = t.pending;
    const fileId = await ctx.db.insert("deviceFiles", {
      ...p,
      storageId: a.storageId,
      keyVersion: a.keyVersion,
      iv: a.iv,
      uploadedBySub: t.actorSub,
      uploadedAt: Date.now(),
    });
    await audit(ctx, {
      actor: { sub: t.actorSub, name: t.actorName },
      action: "file.upload",
      targetType: "file",
      targetId: fileId,
      deviceId: p.deviceId,
      meta: { kind: p.kind, mime: p.mime, size: p.size, ownerType: p.ownerType },
    });
    return fileId;
  },
});

export const getFile = internalQuery({
  args: { fileId: v.id("deviceFiles") },
  handler: async (ctx, { fileId }) => {
    const f = await ctx.db.get(fileId);
    return f && !f.deletedAt ? f : null;
  },
});

// ---------- HTTP routes (browser, CORS limited to MYMOONLIT_ORIGIN) ----------

export function corsHeaders(): Record<string, string> {
  const origin = process.env.MYMOONLIT_ORIGIN;
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

export const preflight = httpAction(async () => new Response(null, { status: 204, headers: corsHeaders() }));

export const uploadHttp = httpAction(async (ctx, request) => {
  const cors = corsHeaders();
  try {
    const token = new URL(request.url).searchParams.get("t") ?? "";
    const { jti } = await verifyTicket(token, "upload");
    // Validate content-type and declared size before spending the ticket, so a bad request can be retried.
    const peek = await ctx.runQuery(internal.files.peekUploadTicket, { jti });
    const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== peek.mime) fail("VALIDATION", "File type does not match the ticket");
    const declared = request.headers.get("content-length");
    if (declared !== null && Number(declared) !== peek.size) fail("VALIDATION", "File size does not match the ticket");
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length !== peek.size) fail("VALIDATION", "File size does not match the ticket");

    // Redeem is one mutation that checks usedAt, so the ticket stays single use under concurrency.
    await ctx.runMutation(internal.files.redeemTicket, { jti, purpose: "upload" });

    const enc = await encryptBytes(bytes);
    const storageId = await ctx.storage.store(new Blob([enc.data as BlobPart], { type: "application/octet-stream" }));
    try {
      const fileId = await ctx.runMutation(internal.files.recordUpload, { jti, storageId, iv: enc.iv, keyVersion: enc.keyVersion });
      return jsonResponse(200, { ok: true, fileId }, cors);
    } catch (e) {
      await ctx.storage.delete(storageId);
      throw e;
    }
  } catch (e) {
    return errorResponse(e, "files.upload", cors);
  }
});

export const downloadHttp = httpAction(async (ctx, request) => {
  const cors = corsHeaders();
  try {
    const token = new URL(request.url).searchParams.get("t") ?? "";
    const { jti, disposition } = await verifyTicket(token, "download");
    const ticket = await ctx.runMutation(internal.files.redeemTicket, { jti, purpose: "download" });
    const file = ticket.fileId ? await ctx.runQuery(internal.files.getFile, { fileId: ticket.fileId }) : null;
    if (!file) fail("NOT_FOUND", "File not found");

    const blob = await ctx.storage.get(file.storageId);
    if (!blob) fail("NOT_FOUND", "File not found");
    const plain = await decryptBytes(file.keyVersion, file.iv, new Uint8Array(await blob.arrayBuffer()));

    const ascii = file.fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return new Response(plain as BodyInit, {
      status: 200,
      headers: {
        ...cors,
        "Content-Type": file.mime,
        "Content-Disposition": `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    return errorResponse(e, "files.download", cors);
  }
});
