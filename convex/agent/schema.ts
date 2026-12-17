import { defineTable } from "convex/server";
import { v } from "convex/values";

// Moonlit Agent tables (docs/AGENT.md). Spread into the main schema.
// Agent policies live in their own table (`agentPolicies`), not in `mdmPolicies`: mdmPolicies bodies are AMAPI-shaped
// and are pushed to Google, while an agent policy is the JSON of AGENT.md section 7 that the device fetches itself.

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
  })
    .index("by_device", ["deviceId"])
    .index("by_thumbprint", ["thumbprint"]),

  // The token value is never stored: only its SHA-256 (hex).
  agentEnrollments: defineTable({
    tokenHash: v.string(),
    deviceId: v.optional(v.id("devices")),
    purpose: v.string(),
    policyKey: v.string(),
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
    appId: v.id("agentApps"),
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
