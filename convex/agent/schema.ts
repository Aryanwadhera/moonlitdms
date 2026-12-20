import { defineTable } from "convex/server";
import { v } from "convex/values";

// Moonlit Agent tables (docs/AGENT.md). Spread into the main schema.
// Agent policies live in their own table (`agentPolicies`), not in `mdmPolicies`: mdmPolicies bodies are AMAPI-shaped
// and are pushed to Google, while an agent policy is the JSON of AGENT.md section 7 that the device fetches itself.

export const vSupportPin = v.object({ alg: v.string(), iterations: v.number(), salt: v.string(), hash: v.string() });

export const vChannel = v.union(v.literal("stable"), v.literal("test"));

export const agentTables = {
  // One row per registered device key. Rows are never deleted: revokedAt closes them (release, wipe, re-enroll).
  agentDevices: defineTable({
    deviceId: v.id("devices"),
    publicKeyJwk: v.object({ kty: v.string(), crv: v.string(), x: v.string(), y: v.string() }),
    kid: v.string(), // RFC 7638 thumbprint of the public key
    thumbprint: v.string(),
    agentVersion: v.optional(v.string()),
    registeredAt: v.number(),
    lastSeenAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    policyKey: v.optional(v.string()),
    policyVersionApplied: v.optional(v.number()),
    // Set when the policy is assigned to this device (agent.policy.assign). Decides "fresh" (policies.ts).
    policyAssignedAt: v.optional(v.number()),
    // Per-device support PIN (PBKDF2-SHA256 hash computed by MyMoonlit; never a plaintext PIN). Absent = support exit disabled.
    supportPin: v.optional(vSupportPin),
    // Bumped when the PIN changes, so the policy version the agent sees changes and it refetches.
    pinRev: v.optional(v.number()),
    // Last time agent.deviceInfo.view was audited for this device (at most one entry per 10 minutes).
    deviceInfoViewedAt: v.optional(v.number()),
    // Live mode (docs/AGENT.md section 5): until this time the agent polls every 2 s and heartbeats every 10 s.
    liveUntil: v.optional(v.number()),
    // Last time mdm.live.start was audited for this device (at most one entry per 10 minutes).
    liveAuditedAt: v.optional(v.number()),
  })
    .index("by_device", ["deviceId"])
    .index("by_thumbprint", ["thumbprint"]),

  // The token value is never stored: only its SHA-256 (hex).
  agentEnrollments: defineTable({
    tokenHash: v.string(),
    deviceId: v.optional(v.id("devices")),
    purpose: v.string(),
    policyKey: v.string(),
    supportPin: v.optional(vSupportPin), // initial per-device PIN; copied to the agent on register
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    createdBySub: v.string(),
    createdAt: v.number(),
  })
    .index("by_token_hash", ["tokenHash"])
    .index("by_device", ["deviceId"]),

  agentApps: defineTable({
    packageName: v.string(),
    isAgent: v.boolean(),
    signingCertSha256: v.string(), // lowercase hex; the cert all earlier versions were signed with
    createdAt: v.number(),
    createdBySub: v.string(),
  }).index("by_package", ["packageName"]),

  agentAppVersions: defineTable({
    // Absent while the package has no agentApps row: the row is created only when a version is activated.
    appId: v.optional(v.id("agentApps")),
    packageName: v.string(),
    versionCode: v.number(),
    versionName: v.string(),
    sha256: v.string(), // lowercase hex of the APK
    signingCertSha256: v.string(), // lowercase hex
    storageId: v.id("_storage"),
    size: v.number(),
    channel: vChannel,
    isAgent: v.boolean(),
    // pending_approval: waits for a destructive catalog_publish approval (new package or agent cert change).
    status: v.union(v.literal("active"), v.literal("pending_approval")),
    uploadedBySub: v.string(),
    createdAt: v.number(),
  })
    .index("by_app", ["appId", "versionCode"])
    .index("by_package", ["packageName", "versionCode"])
    .index("by_storage", ["storageId"]),

  // createUpload -> finalize staging. The declared hash and cert are what finalize verifies the blob against.
  agentUploads: defineTable({
    packageName: v.string(),
    versionCode: v.number(),
    versionName: v.string(),
    sha256: v.string(),
    signingCertSha256: v.string(),
    isAgent: v.boolean(),
    createdBySub: v.string(),
    createdAt: v.number(),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
  }),

  agentPolicies: defineTable({
    key: v.string(),
    displayName: v.string(),
    body: v.any(), // docs/AGENT.md section 7
    version: v.number(),
    updatedBySub: v.string(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // The Moonlit staff code (one row, key "default"): PBKDF2-SHA256 hash computed by MyMoonlit, never a plaintext code.
  agentStaffCode: defineTable({
    key: v.string(),
    pin: vSupportPin,
    updatedAt: v.number(),
    updatedBySub: v.string(),
  }).index("by_key", ["key"]),

  // "Contact Moonlit" requests from the tablet (POST /agent/v1/help).
  deviceHelpRequests: defineTable({
    deviceId: v.id("devices"),
    agentDeviceId: v.id("agentDevices"),
    category: v.union(v.literal("device"), v.literal("app"), v.literal("network"), v.literal("other")),
    message: v.optional(v.string()),
    contactName: v.optional(v.string()),
    contactPhone: v.optional(v.string()),
    status: v.union(v.literal("open"), v.literal("resolved")),
    createdAt: v.number(),
    resolvedAt: v.optional(v.number()),
    resolvedBySub: v.optional(v.string()),
    resolvedByName: v.optional(v.string()),
    resolveNote: v.optional(v.string()),
  })
    .index("by_status", ["status"])
    .index("by_device", ["deviceId"]),

  apiKeys: defineTable({
    name: v.string(),
    prefix: v.string(),
    secretHmac: v.string(),
    scopes: v.array(v.string()),
    createdBySub: v.string(),
    createdAt: v.number(),
    expiresAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    lastUsedAt: v.optional(v.number()),
  }).index("by_prefix", ["prefix"]),

  // Fixed-window rate limit counters, one row per key per minute.
  apiKeyRates: defineTable({ keyId: v.id("apiKeys"), windowStart: v.number(), count: v.number() })
    .index("by_key_window", ["keyId", "windowStart"])
    .index("by_window", ["windowStart"]),
};
