import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { vActor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { LIMITS } from "../shared";
import { getProvider } from "./provider";
import { requireConnected, viaProvider } from "./util";
import { processEnv } from "./env";

export const DEFAULT_POLICY_KEY = "passport-kiosk-v1";
export const DEFAULT_KIOSK_PACKAGE = "co.passportos.counter"; // placeholder until the founder decides K1/K2 (plan section 6)
export const CHROME_PACKAGE = "com.android.chrome";

type Json = Record<string, unknown>;

/**
 * Version-controlled `passport-kiosk-v1` template.
 *
 * Kiosk app, one of two options (plan section 6):
 *  - Native package (K2): pass `kioskPackage` (default placeholder `co.passportos.counter`).
 *  - Managed Google Play WEB APP (K1): create the web app for https://app.passportos.co/device in the AMAPI
 *    console/API (enterprises.webApps.create), pass the package name Google assigns as `kioskPackage` and set
 *    `webApp: true`. Chrome is then added as FORCE_INSTALLED, because web apps run on Chrome.
 */
export function buildKioskPolicy(params: { kioskPackage?: string; webApp?: boolean } = {}): Json {
  const kioskPackage = params.kioskPackage || DEFAULT_KIOSK_PACKAGE;
  const applications: Json[] = [
    { packageName: kioskPackage, installType: "KIOSK", autoUpdateMode: "AUTO_UPDATE_HIGH_PRIORITY" },
  ];
  if (params.webApp) applications.push({ packageName: CHROME_PACKAGE, installType: "FORCE_INSTALLED" });
  return {
    applications,
    keyguardDisabled: true,
    statusReportingSettings: {
      applicationReportsEnabled: true,
      hardwareStatusEnabled: true,
      softwareInfoEnabled: true,
      memoryInfoEnabled: true,
      networkInfoEnabled: true,
      powerManagementEventsEnabled: true,
      deviceSettingsEnabled: true,
      displayInfoEnabled: true,
    },
    systemUpdate: { type: "WINDOWED", startMinutes: 120, endMinutes: 300 }, // 02:00 to 05:00 device local time
    factoryResetDisabled: true,
    // Replaces the deprecated debuggingFeaturesAllowed:false
    advancedSecurityOverrides: { developerSettings: "DEVELOPER_SETTINGS_DISABLED" },
    safeBootDisabled: true,
    usbFileTransferDisabled: true,
    addUserDisabled: true,
    screenCaptureDisabled: false, // support may need screenshots
    kioskCustomization: {
      powerButtonActions: "POWER_BUTTON_AVAILABLE", // staff must be able to power the tablet off and on
      systemErrorWarnings: "ERROR_AND_WARNINGS_MUTED",
      systemNavigation: "NAVIGATION_DISABLED",
      statusBar: "NOTIFICATIONS_AND_SYSTEM_INFO_DISABLED",
      deviceSettings: "SETTINGS_ACCESS_BLOCKED",
    },
  };
}

/** The package that the policy runs as kiosk, if any. */
export function kioskPackageOf(body: unknown): string | undefined {
  const apps = (body as { applications?: unknown })?.applications;
  if (!Array.isArray(apps)) return undefined;
  const k = apps.find((a) => a && a.installType === "KIOSK" && typeof a.packageName === "string");
  return k?.packageName;
}

export function changedTopLevelKeys(before: unknown, after: unknown): string[] {
  const a = (before ?? {}) as Json;
  const b = (after ?? {}) as Json;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort();
}

/** Inserts the template if missing. Idempotent. */
export async function ensurePolicySeeded(ctx: MutationCtx) {
  const existing = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", DEFAULT_POLICY_KEY)).first();
  if (existing) return;
  await ctx.db.insert("mdmPolicies", {
    key: DEFAULT_POLICY_KEY,
    displayName: "Passport kiosk",
    body: buildKioskPolicy({ kioskPackage: processEnv().MDM_KIOSK_PACKAGE }),
    version: 1,
    updatedBySub: "system",
    updatedAt: Date.now(),
  });
  await audit(ctx, { actor: "system", action: "mdm.policy.seed", targetType: "mdmPolicy", targetId: DEFAULT_POLICY_KEY });
}

const view = (p: { key: string; displayName: string; body: unknown; version: number; providerName?: string; syncedAt?: number; updatedBySub: string; updatedAt: number }) => ({
  key: p.key,
  displayName: p.displayName,
  body: p.body,
  version: p.version,
  providerName: p.providerName,
  syncedAt: p.syncedAt,
  updatedBySub: p.updatedBySub,
  updatedAt: p.updatedAt,
});

export const list = internalMutation({
  args: { actor: vActor, args: v.object({}) },
  handler: async (ctx) => {
    await ensurePolicySeeded(ctx);
    const rows = await ctx.db.query("mdmPolicies").collect();
    return { items: rows.map(view) };
  },
});

export const get = internalMutation({
  args: { actor: vActor, args: v.object({ key: v.string() }) },
  handler: async (ctx, { args }) => {
    await ensurePolicySeeded(ctx);
    const p = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", args.key)).first();
    if (!p) fail("NOT_FOUND", "Policy not found");
    return view(p);
  },
});

// Step 1 of an update: validate everything, compute the diff. No writes.
export const prepareUpdate = internalQuery({
  args: { key: v.string(), body: v.any(), reason: v.string(), confirmKey: v.string() },
  handler: async (ctx, a) => {
    const { enterpriseName } = await requireConnected(ctx);
    const p = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", a.key)).first();
    if (!p) fail("NOT_FOUND", "Policy not found");
    if (a.confirmKey !== a.key) fail("VALIDATION", "Type the policy key to confirm the change");
    const reason = a.reason.trim();
    if (!reason || reason.length > LIMITS.shortText) fail("VALIDATION", `A reason (up to ${LIMITS.shortText} characters) is required`);
    if (!a.body || typeof a.body !== "object" || Array.isArray(a.body)) fail("VALIDATION", "Policy body must be a JSON object");
    if (JSON.stringify(a.body).length > 64 * 1024) fail("VALIDATION", "Policy body is too large");
    const changedKeys = changedTopLevelKeys(p.body, a.body);
    if (changedKeys.length === 0) fail("VALIDATION", "The policy body has no changes");
    return { enterpriseName, version: p.version, changedKeys };
  },
});

export const commitUpdate = internalMutation({
  args: {
    actor: vActor,
    key: v.string(),
    body: v.any(),
    reason: v.string(),
    expectedVersion: v.number(),
    providerName: v.string(),
    changedKeys: v.array(v.string()),
  },
  handler: async (ctx, a) => {
    const p = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", a.key)).first();
    if (!p) fail("NOT_FOUND", "Policy not found");
    if (p.version !== a.expectedVersion) fail("CONFLICT", "The policy changed while you were editing. Reload and try again");
    const version = p.version + 1;
    const now = Date.now();
    await ctx.db.patch(p._id, { body: a.body, version, providerName: a.providerName, syncedAt: now, updatedBySub: a.actor.sub, updatedAt: now });
    await audit(ctx, {
      actor: a.actor,
      action: "mdm.policy.update",
      targetType: "mdmPolicy",
      targetId: a.key,
      meta: { changedKeys: a.changedKeys, version, reason: a.reason.trim() },
    });
    return { key: a.key, version, changedKeys: a.changedKeys };
  },
});

export const markSynced = internalMutation({
  args: { key: v.string(), providerName: v.string() },
  handler: async (ctx, a) => {
    const p = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", a.key)).first();
    if (p) await ctx.db.patch(p._id, { providerName: a.providerName, syncedAt: Date.now() });
  },
});

export const getBody = internalQuery({
  args: { key: v.string() },
  handler: async (ctx, a) => {
    const p = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", a.key)).first();
    return p ? { body: p.body as Json, providerName: p.providerName } : null;
  },
});

// Two-step: prepare (validates the typed confirmation + reason) -> patch at the provider -> commit (version bump + audit).
export const update = internalAction({
  args: {
    actor: vActor,
    args: v.object({
      key: v.string(),
      body: v.any(),
      reason: v.string(),
      confirm: v.object({ assetTagOrKey: v.string() }),
    }),
  },
  handler: async (ctx, { actor, args }): Promise<{ key: string; version: number; changedKeys: string[] }> => {
    const prep: { enterpriseName: string; version: number; changedKeys: string[] } = await ctx.runQuery(internal.mdm.policies.prepareUpdate, {
      key: args.key,
      body: args.body,
      reason: args.reason,
      confirmKey: args.confirm.assetTagOrKey,
    });
    const { providerName } = await viaProvider(() =>
      getProvider().upsertPolicy({ enterpriseName: prep.enterpriseName, policyKey: args.key, body: args.body }),
    );
    return ctx.runMutation(internal.mdm.policies.commitUpdate, {
      actor,
      key: args.key,
      body: args.body,
      reason: args.reason,
      expectedVersion: prep.version,
      providerName,
      changedKeys: prep.changedKeys,
    });
  },
});
