import { v } from "convex/values";

// Every enum lives here once. Keep in sync with docs/API.md.

export const DEVICE_TYPES = ["tablet", "phone", "laptop", "desktop", "router", "hotspot", "printer", "display", "other"] as const;
export const DEVICE_STATUSES = ["in_stock", "deployed", "repair", "lost", "retired"] as const;
export const DEVICE_PURPOSES = ["passport_kiosk", "staff", "office", "demo", "other"] as const;
export const LOCATION_KINDS = ["office", "storage", "passport_store", "home", "repair_shop", "other"] as const;
export const INSURANCE_STATUSES = ["active", "expired", "cancelled"] as const;
export const CLAIM_STATUSES = ["draft", "filed", "approved", "denied", "paid", "closed"] as const;
export const CONNECTION_KINDS = ["data_plan", "wifi", "account", "license", "other"] as const;
export const CONNECTION_STATUSES = ["active", "suspended", "cancelled"] as const;
export const FILE_OWNER_TYPES = ["device", "insurance", "claim", "connection"] as const;
export const FILE_KINDS = [
  "receipt",
  "warranty",
  "insurance_certificate",
  "policy_document",
  "claim_evidence",
  "photo",
  "other",
] as const;

const lit = <T extends readonly string[]>(xs: T) =>
  v.union(...(xs.map((x) => v.literal(x)) as unknown as [ReturnType<typeof v.literal<T[number]>>]));

export const vDeviceType = lit(DEVICE_TYPES);
export const vDeviceStatus = lit(DEVICE_STATUSES);
export const vDevicePurpose = lit(DEVICE_PURPOSES);
export const vLocationKind = lit(LOCATION_KINDS);
export const vInsuranceStatus = lit(INSURANCE_STATUSES);
export const vClaimStatus = lit(CLAIM_STATUSES);
export const vConnectionKind = lit(CONNECTION_KINDS);
export const vConnectionStatus = lit(CONNECTION_STATUSES);
export const vFileOwnerType = lit(FILE_OWNER_TYPES);
export const vFileKind = lit(FILE_KINDS);

// AES-GCM sealed value (see lib/crypto.ts).
export const vSealed = v.object({ v: v.number(), iv: v.string(), ct: v.string() });

export const ADMIN_ROLES = ["staff_owner", "staff_admin"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const LIMITS = {
  shortText: 200,
  longText: 5000,
  fileBytes: 15 * 1024 * 1024, // Convex HTTP action body limit is 20 MB
  pageSize: 100,
  rpcTokenMaxAgeSec: 60,
  fileTicketTtlMs: 5 * 60 * 1000,
} as const;

export const FILE_MIME_ALLOWLIST = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/heic",
  "image/webp",
  "text/plain",
] as const;
