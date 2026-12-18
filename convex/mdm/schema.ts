import { defineTable } from "convex/server";
import { v } from "convex/values";
import { COMMAND_TYPES_ALL, type CommandType } from "./catalog";

// MDM tables (Phase 2/3). Owned by the MDM workstream (convex/mdm/**).
// Engine-agnostic: provider = "fake" | "amapi" (later "agent" / "headwind").

export const vMdmCommandType = v.union(
  ...(COMMAND_TYPES_ALL.map((t) => v.literal(t)) as unknown as [ReturnType<typeof v.literal<CommandType>>]),
);

export const COMMAND_STATUSES = [
  "awaiting_approval",
  "approved",
  "pending",
  "received",
  "running",
  "done",
  "failed",
  "expired",
  "rejected",
  "cancelled",
] as const;
export type CommandStatus = (typeof COMMAND_STATUSES)[number];
export const vCommandStatus = v.union(...(COMMAND_STATUSES.map((x) => v.literal(x)) as unknown as [ReturnType<typeof v.literal<CommandStatus>>]));
export const vTier = v.union(v.literal("safe"), v.literal("standard"), v.literal("protective"), v.literal("destructive"));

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
    // Provider `agent` only (docs/AGENT.md section 5). All optional, so the AMAPI path is unchanged.
    agentVersion: v.optional(v.string()),
    policyVersionApplied: v.optional(v.number()),
    batteryCharging: v.optional(v.boolean()),
    batteryPlugged: v.optional(v.string()),
    batteryHealth: v.optional(v.string()),
    batteryTempC: v.optional(v.number()),
    memoryAvailBytes: v.optional(v.number()),
    memoryTotalBytes: v.optional(v.number()),
    androidSdk: v.optional(v.number()),
    buildId: v.optional(v.string()),
    uptimeMs: v.optional(v.number()),
    bootAt: v.optional(v.number()),
    screenOn: v.optional(v.boolean()),
    supportSession: v.optional(v.object({ startedAt: v.number(), until: v.number(), by: v.union(v.literal("pin"), v.literal("remote")), codeId: v.optional(v.string()), codeLabel: v.optional(v.string()), full: v.optional(v.boolean()) })),
    // Latest install progress or result reported by the agent (docs/AGENT.md section 5).
    install: v.optional(
      v.object({
        package: v.string(),
        versionCode: v.optional(v.number()),
        state: v.union(v.literal("downloading"), v.literal("verifying"), v.literal("installing"), v.literal("needs_user_action"), v.literal("installed"), v.literal("failed")),
        pct: v.optional(v.number()),
        code: v.optional(v.string()),
        message: v.optional(v.string()),
        at: v.number(),
      }),
    ),
    kioskPackage: v.optional(v.string()),
    kioskInLockTask: v.optional(v.boolean()),
    kioskForeground: v.optional(v.boolean()),
    kioskLastForegroundAt: v.optional(v.number()),
    network: v.optional(
      v.object({
        type: v.string(),
        ssid: v.optional(v.string()),
        rssi: v.optional(v.number()),
        ip: v.optional(v.string()),
        carrier: v.optional(v.string()),
        signalLevel: v.optional(v.number()),
        // Agent >= 1.4.1: connectivity state and a weak Wi-Fi signal flag.
        state: v.optional(v.union(v.literal("online"), v.literal("no_internet"), v.literal("captive"), v.literal("offline"))),
        weak: v.optional(v.boolean()),
      }),
    ),
    // ICCIDs are never stored here: only the last 4 digits and whether the hash matched a deviceConnections row.
    sims: v.optional(
      v.array(
        v.object({
          slot: v.number(),
          carrier: v.optional(v.string()),
          phoneNumber: v.optional(v.string()),
          iccidLast4: v.optional(v.string()),
          match: v.union(v.literal("matched"), v.literal("other_device"), v.literal("unregistered"), v.literal("unknown")),
        }),
      ),
    ),
    // Last location the device sent (telemetry with reportLocation, or a locate result). Kept until a newer one arrives.
    location: v.optional(v.object({ lat: v.number(), lng: v.number(), accuracyM: v.optional(v.number()), at: v.number() })),
    errors: v.optional(v.array(v.object({ code: v.string(), at: v.optional(v.number()) }))),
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

  // Commands for every provider. Tiers and the approval rule: convex/mdm/catalog.ts, docs/AGENT.md section 2.
  mdmCommands: defineTable({
    deviceId: v.optional(v.id("devices")), // absent for policy proposals and catalog publishes
    targetKey: v.optional(v.string()), // policy key or package name when there is no device (the approver's phrase)
    type: vMdmCommandType,
    tier: v.optional(vTier), // optional only so rows from before the agent release still validate
    reason: v.string(),
    params: v.optional(v.any()),
    requestedBySub: v.string(),
    requestedByName: v.optional(v.string()),
    requestedByRole: v.optional(v.string()),
    requestedAt: v.number(),
    via: v.optional(v.string()), // portal | apikey
    status: vCommandStatus,
    approvalDeadline: v.optional(v.number()),
    approvedBySub: v.optional(v.string()),
    approvedByName: v.optional(v.string()),
    approvedAt: v.optional(v.number()),
    selfApproved: v.optional(v.boolean()),
    selfApproveReason: v.optional(v.string()),
    rejectedBySub: v.optional(v.string()),
    rejectedByName: v.optional(v.string()),
    rejectedAt: v.optional(v.number()),
    rejectReason: v.optional(v.string()),
    expiresAt: v.optional(v.number()), // delivery deadline once approved or pending
    receivedAt: v.optional(v.number()),
    startedAt: v.optional(v.number()),
    result: v.optional(v.any()),
    providerOperation: v.optional(v.string()),
    error: v.optional(v.string()),
    doneAt: v.optional(v.number()),
    // Legacy two-step flow (removed). Kept optional so old rows validate.
    confirmDeadline: v.optional(v.number()),
    confirmedAt: v.optional(v.number()),
  })
    .index("by_device", ["deviceId", "requestedAt"])
    .index("by_status", ["status"])
    .index("by_requested", ["requestedAt"])
    .index("by_operation", ["providerOperation"]),
};
