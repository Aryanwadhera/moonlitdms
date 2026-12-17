import { defineTable } from "convex/server";
import { v } from "convex/values";

// MDM tables (Phase 2/3). Owned by the MDM workstream (convex/mdm/**).
// Engine-agnostic: provider = "fake" | "amapi" (later "agent" / "headwind").

export const vMdmCommandType = v.union(
  v.literal("lock"),
  v.literal("reboot"),
  v.literal("start_lost_mode"),
  v.literal("stop_lost_mode"),
  v.literal("clear_app_data"),
  v.literal("wipe"),
  v.literal("policy_change"),
);

export const mdmTables = {
  // Singleton-ish: one row per provider connection (enterprise name is not secret).
  mdmSettings: defineTable({
    provider: v.string(),
    enterpriseName: v.optional(v.string()),
    signupUrlName: v.optional(v.string()),
    connectedAt: v.optional(v.number()),
    connectedBySub: v.optional(v.string()),
    lastReconcileAt: v.optional(v.number()),
    lastReconcileError: v.optional(v.string()),
  }).index("by_provider", ["provider"]),

  mdmPolicies: defineTable({
    key: v.string(), // e.g. passport-kiosk-v1
    displayName: v.string(),
    body: v.any(), // policy JSON owned by Moonlit
    version: v.number(),
    providerName: v.optional(v.string()),
    syncedAt: v.optional(v.number()),
    updatedBySub: v.string(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Token value / QR are NEVER stored.
  mdmEnrollments: defineTable({
    deviceId: v.optional(v.id("devices")),
    policyKey: v.string(),
    providerTokenName: v.optional(v.string()),
    oneTimeUse: v.boolean(),
    expiresAt: v.number(),
    createdBySub: v.string(),
    createdAt: v.number(),
    revokedAt: v.optional(v.number()),
    consumedAt: v.optional(v.number()),
  }).index("by_device", ["deviceId"]),

  // Latest live state per device (replaced on each sync).
  mdmSnapshots: defineTable({
    deviceId: v.id("devices"),
    provider: v.string(),
    providerDeviceName: v.string(),
    state: v.optional(v.string()),
    lastStatusReportAt: v.optional(v.number()),
    lastPolicySyncAt: v.optional(v.number()),
    osVersion: v.optional(v.string()),
    securityPatch: v.optional(v.string()),
    batteryPct: v.optional(v.number()),
    batteryAt: v.optional(v.number()),
    storageFreeBytes: v.optional(v.number()),
    storageTotalBytes: v.optional(v.number()),
    appVersions: v.optional(v.record(v.string(), v.string())),
    kioskAppInstalled: v.optional(v.boolean()),
    policyCompliant: v.optional(v.boolean()),
    nonCompliance: v.optional(v.array(v.string())),
    hardware: v.optional(
      v.object({
        serial: v.optional(v.string()),
        imei: v.optional(v.string()),
        wifiMac: v.optional(v.string()),
        brand: v.optional(v.string()),
        model: v.optional(v.string()),
      }),
    ),
    identityMismatch: v.optional(v.array(v.string())),
    syncedAt: v.number(),
  })
    .index("by_device", ["deviceId"])
    .index("by_provider_device", ["providerDeviceName"]),

  // Devices the MDM knows about that could not be bound to an asset automatically.
  mdmUnmatched: defineTable({
    provider: v.string(),
    providerDeviceName: v.string(),
    serial: v.optional(v.string()),
    reason: v.string(),
    seenAt: v.number(),
    resolvedAt: v.optional(v.number()),
  }).index("by_provider_device", ["providerDeviceName"]),

  // Two-step destructive actions: request → confirm (same actor, within 2 min) → execute.
  mdmCommands: defineTable({
    deviceId: v.id("devices"),
    type: vMdmCommandType,
    reason: v.string(),
    params: v.optional(v.any()),
    requestedBySub: v.string(),
    requestedByName: v.optional(v.string()),
    requestedAt: v.number(),
    confirmDeadline: v.number(),
    confirmedAt: v.optional(v.number()),
    status: v.union(
      v.literal("awaiting_confirm"),
      v.literal("pending"),
      v.literal("done"),
      v.literal("failed"),
      v.literal("expired"),
      v.literal("cancelled"),
    ),
    providerOperation: v.optional(v.string()),
    error: v.optional(v.string()),
    doneAt: v.optional(v.number()),
  })
    .index("by_device", ["deviceId", "requestedAt"])
    .index("by_status", ["status"])
    .index("by_operation", ["providerOperation"]),
};
