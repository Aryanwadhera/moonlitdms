import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { fail } from "../lib/errors";
import { FAKE_ENTERPRISE } from "./fake";
import { providerName } from "./provider";

type Ctx = QueryCtx | MutationCtx;

export const norm = (s: string) => s.toUpperCase().replace(/\s+/g, "");
export const normMac = (s: string) => s.toLowerCase().replace(/[^0-9a-f]/g, "");

/** The settings row of the configured provider, if any. */
export async function getSettings(ctx: Ctx): Promise<Doc<"mdmSettings"> | null> {
  return ctx.db
    .query("mdmSettings")
    .withIndex("by_provider", (q) => q.eq("provider", providerName()))
    .first();
}

/** Connected: fake = a settings row exists; amapi = the row has an enterprise name. */
export function connectedEnterprise(row: Doc<"mdmSettings"> | null): string | undefined {
  if (!row) return undefined;
  if (row.provider === "fake") return row.enterpriseName ?? FAKE_ENTERPRISE;
  return row.enterpriseName;
}

export async function requireConnected(ctx: Ctx): Promise<{ settings: Doc<"mdmSettings">; enterpriseName: string }> {
  const settings = await getSettings(ctx);
  const enterpriseName = connectedEnterprise(settings);
  if (!settings || !enterpriseName) fail("MDM_UNAVAILABLE", "MDM is not connected. Connect the provider in Settings first.");
  return { settings, enterpriseName };
}

/** Run a provider call; any provider failure becomes a safe MDM_UNAVAILABLE message (never raw secrets). */
export async function viaProvider<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e && typeof e === "object" && "data" in e) throw e; // already a ConvexError
    const msg = e instanceof Error ? e.message : "unknown error";
    fail("MDM_UNAVAILABLE", `MDM provider error: ${msg.slice(0, 300)}`);
  }
}

export function safeError(e: unknown): string {
  if (e && typeof e === "object" && "data" in e) {
    const d = (e as { data: unknown }).data;
    if (d && typeof d === "object" && "message" in d) return String((d as { message: unknown }).message).slice(0, 300);
  }
  return (e instanceof Error ? e.message : "unknown error").slice(0, 300);
}
