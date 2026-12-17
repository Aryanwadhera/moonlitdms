import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { vActor } from "../lib/actor";
import { audit } from "../lib/audit";
import { fail } from "../lib/errors";
import { LIMITS } from "../shared";
import { getProvider } from "./provider";
import { completeCommand } from "./commands";
import { APPROVAL_WINDOW_MS } from "./catalog";
import { requireConnected, safeError, viaProvider } from "./util";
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

// mdm.policies.update is a destructive policy_change: it waits for a second admin (docs/AGENT.md section 2). Nothing is
// patched at the provider and the stored version does not move until the approval; applyApproved then does both.
export const update = internalMutation({
  args: {
    actor: vActor,
    args: v.object({
      key: v.string(),
      body: v.any(),
      reason: v.string(),
      confirm: v.object({ assetTagOrKey: v.string() }),
    }),
  },
  handler: async (ctx, { actor, args }) => {
    if (actor.via !== "portal") fail("FORBIDDEN", "A destructive request is only available from the MyMoonlit portal");
    await requireConnected(ctx);
    const p = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", args.key)).first();
    if (!p) fail("NOT_FOUND", "Policy not found");
    if (args.confirm.assetTagOrKey !== args.key) fail("VALIDATION", "Type the policy key to confirm the change");
    const reason = args.reason.trim();
    if (!reason || reason.length > LIMITS.shortText) fail("VALIDATION", `A reason (up to ${LIMITS.shortText} characters) is required`);
    if (!args.body || typeof args.body !== "object" || Array.isArray(args.body)) fail("VALIDATION", "Policy body must be a JSON object");
    if (JSON.stringify(args.body).length > 64 * 1024) fail("VALIDATION", "Policy body is too large");
    const changedKeys = changedTopLevelKeys(p.body, args.body);
    if (changedKeys.length === 0) fail("VALIDATION", "The policy body has no changes");
    const now = Date.now();
    const open = await ctx.db.query("mdmCommands").withIndex("by_status", (q) => q.eq("status", "awaiting_approval")).take(200);
    if (open.some((c) => c.type === "policy_change" && !c.deviceId && c.targetKey === args.key && (c.params as { mdm?: boolean })?.mdm && c.approvalDeadline! >= now)) {
      fail("CONFLICT", "A change to this policy is already awaiting approval");
    }
    const approvalDeadline = now + APPROVAL_WINDOW_MS;
    const commandId = await ctx.db.insert("mdmCommands", {
      type: "policy_change",
      tier: "destructive",
      targetKey: args.key,
      reason,
      params: { mdm: true, policyKey: args.key, body: args.body, baseVersion: p.version, changedKeys },
      requestedBySub: actor.sub,
      requestedByName: actor.name,
      requestedByRole: actor.role,
      requestedAt: now,
      via: actor.via,
      status: "awaiting_approval",
      approvalDeadline,
    });
    await audit(ctx, {
      actor,
      action: "mdm.command.request",
      targetType: "mdmCommand",
      targetId: commandId,
      meta: { type: "policy_change", tier: "destructive", policyKey: args.key, changedKeys, reason, mdm: true },
    });
    return { commandId, status: "awaiting_approval" as const, approvalDeadline };
  },
});

type Applying = { enterpriseName: string; key: string; body: Record<string, unknown>; version: number; changedKeys: string[] };

// Approved: claim the command once (approved -> running) and re-check the base version.
export const beginApply = internalMutation({
  args: { commandId: v.id("mdmCommands") },
  handler: async (ctx, a): Promise<Applying | null> => {
    const c = await ctx.db.get(a.commandId);
    if (!c || c.status !== "approved" || c.type !== "policy_change") return null;
    const p = (c.params ?? {}) as { policyKey: string; body: Record<string, unknown>; baseVersion: number; changedKeys: string[] };
    const cur = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", p.policyKey)).first();
    if (!cur || cur.version !== p.baseVersion) {
      await completeCommand(ctx, { ...c, status: "running" }, { ok: false, error: "The policy changed after this proposal was made. Propose again" });
      return null;
    }
    const { enterpriseName } = await requireConnected(ctx);
    await ctx.db.patch(c._id, { status: "running", startedAt: Date.now() });
    return { enterpriseName, key: p.policyKey, body: p.body, version: cur.version, changedKeys: p.changedKeys };
  },
});

export const finishApply = internalMutation({
  args: { commandId: v.id("mdmCommands"), ok: v.boolean(), providerName: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const c = await ctx.db.get(a.commandId);
    if (!c || c.status !== "running") return;
    if (!a.ok) {
      await completeCommand(ctx, c, { ok: false, error: a.error });
      return;
    }
    const p = (c.params ?? {}) as { policyKey: string; body: unknown; baseVersion: number; changedKeys: string[] };
    const cur = await ctx.db.query("mdmPolicies").withIndex("by_key", (q) => q.eq("key", p.policyKey)).first();
    if (!cur) return completeCommand(ctx, c, { ok: false, error: "Policy not found" });
    const version = cur.version + 1;
    const now = Date.now();
    await ctx.db.patch(cur._id, { body: p.body, version, providerName: a.providerName, syncedAt: now, updatedBySub: c.requestedBySub, updatedAt: now });
    await audit(ctx, {
      actor: { sub: c.approvedBySub ?? "system", name: c.approvedByName },
      action: "mdm.policy.update",
      targetType: "mdmPolicy",
      targetId: p.policyKey,
      meta: { changedKeys: p.changedKeys, version, commandId: c._id, requestedBySub: c.requestedBySub, reason: c.reason },
    });
    await completeCommand(ctx, c, { ok: true });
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

// Scheduled by mdm.commands.approve for an approved mdm policy_change: patch the provider, then bump the version.
export const applyApproved = internalAction({
  args: { commandId: v.id("mdmCommands") },
  handler: async (ctx, a) => {
    const job: Applying | null = await ctx.runMutation(internal.mdm.policies.beginApply, { commandId: a.commandId });
    if (!job) return;
    try {
      const { providerName } = await viaProvider(() => getProvider().upsertPolicy({ enterpriseName: job.enterpriseName, policyKey: job.key, body: job.body }));
      await ctx.runMutation(internal.mdm.policies.finishApply, { commandId: a.commandId, ok: true, providerName });
    } catch (e) {
      await ctx.runMutation(internal.mdm.policies.finishApply, { commandId: a.commandId, ok: false, error: safeError(e) });
    }
  },
});
