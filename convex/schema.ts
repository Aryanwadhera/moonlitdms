import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { agentTables } from "./agent/schema";
import { mdmTables } from "./mdm/schema";
import {
  vClaimStatus,
  vConnectionKind,
  vConnectionStatus,
  vDevicePurpose,
  vDeviceStatus,
  vDeviceType,
  vFileKind,
  vFileOwnerType,
  vInsuranceStatus,
  vLocationKind,
  vSealed,
} from "./shared";

// Moonlit device management (internal). Source of truth for devices.
// MyMoonlit is the only UI; it calls convex/http.ts (/api/v1/rpc) with signed requests.
// People are identified by their Moonlit One `sub` (never email). Money: cents + currency. Dates: epoch ms.
// Convex has no unique constraints: uniqueness (assetTag, serial, imei, iccid, ...) is enforced in mutations.

export default defineSchema({
  devices: defineTable({
    assetTag: v.string(), // ML-0001, generated
    name: v.string(),
    type: vDeviceType,
    make: v.optional(v.string()),
    model: v.optional(v.string()),
    serial: v.string(), // primary physical identity (founder decision 2026-12-17)
    serialNorm: v.string(), // upper-cased, whitespace stripped; used for uniqueness
    imei: v.optional(v.string()),
    imei2: v.optional(v.string()),
    wifiMac: v.optional(v.string()),
    ethernetMac: v.optional(v.string()),
    osName: v.optional(v.string()),

    status: vDeviceStatus,
    locationId: v.optional(v.id("deviceLocations")),
    assigneeSub: v.optional(v.string()),
    assigneeName: v.optional(v.string()), // display snapshot
    assigneeTeam: v.optional(v.string()),
    // MyMoonlit client this device is assigned to (client id, <= 64 alphanumerics) and a display snapshot of its name.
    clientId: v.optional(v.string()),
    clientName: v.optional(v.string()),
    purpose: vDevicePurpose,
    purposeNote: v.optional(v.string()),
    // Full unlock (agent >= 1.5.0): only for purpose "demo". Set by devices.setFullUnlock (docs/AGENT.md section 7).
    fullUnlock: v.optional(v.boolean()),

    purchaseDate: v.optional(v.number()),
    vendor: v.optional(v.string()),
    priceCents: v.optional(v.number()),
    currency: v.optional(v.string()),
    orderRef: v.optional(v.string()),
    warrantyEnd: v.optional(v.number()),
    warrantyProvider: v.optional(v.string()),
    warrantyNotes: v.optional(v.string()),

    notes: v.optional(v.string()),

    // MDM link (Phase 2). Engine-agnostic.
    mdmProvider: v.optional(v.string()), // "agent" | "amapi" | "fake"
    mdmDeviceName: v.optional(v.string()),
    mdmPolicyKey: v.optional(v.string()),
    // Set by an approved `reenroll` command: until then (24 h) a valid enroll token may bind a new agent.
    awaitingReenrollUntil: v.optional(v.number()),

    // Passport link (manual in Phase 1). Passport code is not changed.
    passportStoreDeviceId: v.optional(v.string()),
    passportBusinessId: v.optional(v.string()),
    passportLocationId: v.optional(v.string()),
    passportLabel: v.optional(v.string()),

    createdAt: v.number(),
    createdBySub: v.string(),
    updatedAt: v.number(),
    retiredAt: v.optional(v.number()),
  })
    .index("by_asset_tag", ["assetTag"])
    .index("by_serial_norm", ["serialNorm"])
    .index("by_imei", ["imei"])
    .index("by_status", ["status"])
    .index("by_location", ["locationId"])
    .index("by_assignee", ["assigneeSub"])
    .index("by_client", ["clientId"])
    .index("by_mdm_device", ["mdmDeviceName"])
    .index("by_passport_store_device", ["passportStoreDeviceId"])
    .index("by_warranty_end", ["warrantyEnd"]),

  deviceLocations: defineTable({
    name: v.string(),
    kind: vLocationKind,
    address: v.optional(v.string()),
    passportBusinessId: v.optional(v.string()),
    passportLocationId: v.optional(v.string()),
    notes: v.optional(v.string()),
    createdAt: v.number(),
    archivedAt: v.optional(v.number()),
    // Store exit codes (docs/AGENT.md section 7): PBKDF2 hashes computed by MyMoonlit, max 5. Never returned by locations.* except as id/label.
    exitCodes: v.optional(
      v.array(
        v.object({
          id: v.string(),
          label: v.string(),
          pin: v.object({ alg: v.string(), iterations: v.number(), salt: v.string(), hash: v.string() }),
          createdAt: v.number(),
          createdBySub: v.string(),
        }),
      ),
    ),
    // Store Wi-Fi (docs/AGENT.md section 7): max 5. Passwords are sealed; only the device policy response opens them.
    wifiNetworks: v.optional(
      v.array(
        v.object({
          id: v.string(),
          ssid: v.string(),
          security: v.union(v.literal("open"), v.literal("wpa2"), v.literal("wpa3")),
          hidden: v.boolean(),
          password: v.optional(vSealed),
          createdAt: v.number(),
          createdBySub: v.string(),
        }),
      ),
    ),
  }).index("by_name", ["name"]),

  // Insurance is per device (founder decision 2026-12-17). One `active` row per device; older rows are history.
  deviceInsurance: defineTable({
    deviceId: v.id("devices"),
    insurer: v.string(),
    policyNumber: v.optional(vSealed), // encrypted (DMS_FIELDS_KEY)
    policyNumberLast4: v.optional(v.string()),
    coverageType: v.optional(v.string()),
    coverageLimitCents: v.optional(v.number()),
    deductibleCents: v.optional(v.number()),
    premiumCents: v.optional(v.number()),
    premiumPeriod: v.optional(v.union(v.literal("monthly"), v.literal("yearly"), v.literal("one_time"))),
    currency: v.string(),
    startDate: v.number(),
    endDate: v.optional(v.number()),
    brokerContact: v.optional(v.string()),
    notes: v.optional(v.string()),
    status: vInsuranceStatus,
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_device", ["deviceId"])
    .index("by_status_end", ["status", "endDate"]),

  insuranceClaims: defineTable({
    deviceId: v.id("devices"),
    insuranceId: v.id("deviceInsurance"),
    status: vClaimStatus,
    incidentDate: v.number(),
    filedDate: v.optional(v.number()),
    claimNumber: v.optional(v.string()),
    amountClaimedCents: v.optional(v.number()),
    amountPaidCents: v.optional(v.number()),
    currency: v.string(),
    notes: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_device", ["deviceId"])
    .index("by_insurance", ["insuranceId"]),

  // Data plans and any other service connected to a device. Never passwords or PINs.
  deviceConnections: defineTable({
    deviceId: v.id("devices"),
    kind: vConnectionKind,
    provider: v.string(),
    label: v.optional(v.string()),
    iccid: v.optional(vSealed),
    iccidLast4: v.optional(v.string()),
    iccidHash: v.optional(v.string()), // HMAC for uniqueness without decrypting
    eid: v.optional(v.string()),
    phoneNumber: v.optional(v.string()),
    planName: v.optional(v.string()),
    dataAllowance: v.optional(v.string()),
    monthlyCostCents: v.optional(v.number()),
    currency: v.optional(v.string()),
    renewalDate: v.optional(v.number()),
    accountRef: v.optional(v.string()),
    notes: v.optional(v.string()),
    status: vConnectionStatus,
    startedAt: v.optional(v.number()),
    endedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_device", ["deviceId"])
    .index("by_iccid_hash", ["iccidHash"])
    .index("by_status_renewal", ["status", "renewalDate"]),

  // Encrypted blobs in Convex storage. Never exposed via storage.getUrl.
  deviceFiles: defineTable({
    deviceId: v.id("devices"),
    ownerType: vFileOwnerType,
    ownerId: v.string(), // id of device / insurance / claim / connection row
    kind: vFileKind,
    storageId: v.id("_storage"),
    fileName: v.string(),
    mime: v.string(),
    size: v.number(),
    keyVersion: v.number(),
    iv: v.string(), // base64
    uploadedBySub: v.string(),
    uploadedAt: v.number(),
    deletedAt: v.optional(v.number()),
  })
    .index("by_device", ["deviceId"])
    .index("by_owner", ["ownerType", "ownerId"])
    .index("by_deleted", ["deletedAt"]),

  // One-use tickets for browser upload/download (issued via RPC, redeemed via HTTP).
  fileTickets: defineTable({
    jti: v.string(),
    purpose: v.union(v.literal("upload"), v.literal("download")),
    fileId: v.optional(v.id("deviceFiles")),
    pending: v.optional(
      v.object({
        deviceId: v.id("devices"),
        ownerType: vFileOwnerType,
        ownerId: v.string(),
        kind: vFileKind,
        fileName: v.string(),
        mime: v.string(),
        size: v.number(),
      }),
    ),
    actorSub: v.string(),
    actorName: v.optional(v.string()),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
  })
    .index("by_jti", ["jti"])
    .index("by_expires", ["expiresAt"]),

  // Replay protection for signed RPC requests.
  requestNonces: defineTable({ jti: v.string(), expiresAt: v.number() })
    .index("by_jti", ["jti"])
    .index("by_expires", ["expiresAt"]),

  counters: defineTable({ name: v.string(), value: v.number() }).index("by_name", ["name"]),

  auditLog: defineTable({
    actorSub: v.string(), // "system" for crons / MDM ingest
    actorName: v.optional(v.string()),
    action: v.string(), // e.g. device.create, insurance.reveal, file.download, mdm.command.wipe
    targetType: v.string(),
    targetId: v.string(),
    deviceId: v.optional(v.id("devices")),
    meta: v.optional(v.any()), // changed field NAMES and non-sensitive context only
    at: v.number(),
  })
    .index("by_device", ["deviceId", "at"])
    .index("by_at", ["at"])
    .index("by_actor", ["actorSub", "at"]),

  ...mdmTables,
  ...agentTables,
});
