import { jwtVerify, SignJWT } from "jose";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { b64decode, randomId } from "./crypto";
import { fail } from "./errors";

// One-use file tickets: an HS256 JWT (DMS_TICKET_SECRET) plus a fileTickets row that is marked used on redemption.

function secret(): Uint8Array {
  const raw = process.env.DMS_TICKET_SECRET;
  if (!raw) return fail("INTERNAL", "Server is not configured");
  let bytes: Uint8Array;
  try {
    bytes = b64decode(raw);
  } catch {
    return fail("INTERNAL", "Server is not configured");
  }
  if (bytes.length < 32) return fail("INTERNAL", "Server is not configured");
  return bytes;
}

export type TicketInput = {
  purpose: "upload" | "download";
  ttlMs: number;
  actor: { sub: string; name?: string };
  fileId?: Id<"deviceFiles">;
  pending?: Doc<"fileTickets">["pending"];
  disposition?: "inline" | "attachment";
};

export async function issueTicket(ctx: MutationCtx, t: TicketInput): Promise<{ token: string; expiresAt: number }> {
  const key = secret();
  const jti = randomId();
  const expiresAt = Date.now() + t.ttlMs;
  await ctx.db.insert("fileTickets", {
    jti,
    purpose: t.purpose,
    fileId: t.fileId,
    pending: t.pending,
    actorSub: t.actor.sub,
    actorName: t.actor.name,
    expiresAt,
  });
  const token = await new SignJWT({ purpose: t.purpose, disp: t.disposition })
    .setProtectedHeader({ alg: "HS256" })
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime(Math.ceil(expiresAt / 1000))
    .sign(key);
  return { token, expiresAt };
}

// Checks signature, expiry and purpose. Single use is enforced by files.redeemTicket.
export async function verifyTicket(
  token: string,
  purpose: "upload" | "download",
): Promise<{ jti: string; disposition: "inline" | "attachment" }> {
  const key = secret();
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
    if (payload.purpose !== purpose || typeof payload.jti !== "string") throw new Error("purpose");
    return { jti: payload.jti, disposition: payload.disp === "inline" ? "inline" : "attachment" };
  } catch {
    return fail("UNAUTHENTICATED", "This link is invalid or has expired");
  }
}
