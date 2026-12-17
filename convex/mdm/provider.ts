import { v, type Infer } from "convex/values";
import { createAmapiProvider } from "./amapi";
import { createFakeProvider } from "./fake";
import { processEnv, type Env } from "./env";

// The engine boundary. Everything in convex/mdm/** talks to an MdmProvider, never to a vendor API directly.
// Implementations: "fake" (default; dev, preview, tests) and "amapi" (prod only). Later: "agent", "headwind".
// Types here are provider-neutral; each provider normalizes its own device JSON into NormalizedDevice.

export type ProviderName = "fake" | "amapi";

export const vNormalizedApp = v.object({
  packageName: v.string(),
  versionName: v.optional(v.string()),
  state: v.optional(v.string()),
});

// Snapshot fields of one managed device, as reported by the provider.
export const vNormalizedDevice = v.object({
  name: v.string(), // provider device name (AMAPI: enterprises/x/devices/y)
  state: v.optional(v.string()),
  lastStatusReportAt: v.optional(v.number()),
  lastPolicySyncAt: v.optional(v.number()),
  osVersion: v.optional(v.string()),
  securityPatch: v.optional(v.string()),
  serial: v.optional(v.string()),
  brand: v.optional(v.string()),
  model: v.optional(v.string()),
  imei: v.optional(v.string()),
  wifiMac: v.optional(v.string()),
  batteryPct: v.optional(v.number()),
  batteryAt: v.optional(v.number()),
  storageTotalBytes: v.optional(v.number()),
  storageFreeBytes: v.optional(v.number()),
  apps: v.array(vNormalizedApp),
  policyCompliant: v.optional(v.boolean()),
  nonCompliance: v.array(v.string()),
  policyName: v.optional(v.string()), // applied policy (provider name)
  assetId: v.optional(v.string()), // devices._id carried through enrollment (AMAPI: enrollmentTokenData.assetId)
});
export type NormalizedDevice = Infer<typeof vNormalizedDevice>;

export const COMMAND_TYPES = ["lock", "reboot", "start_lost_mode", "stop_lost_mode", "clear_app_data"] as const;
export type ProviderCommandType = (typeof COMMAND_TYPES)[number];

export type CommandParams = {
  message?: string;
  phoneNumber?: string;
  organization?: string;
  packageNames?: string[];
};

export type WipeParams = { reason?: string; preserveResetProtection?: boolean };

export interface MdmProvider {
  readonly name: ProviderName;
  createSignupUrl(a: { callbackUrl: string; adminEmail?: string }): Promise<{ signupUrl: string; signupUrlName: string }>;
  createEnterprise(a: { signupUrlName: string; enterpriseToken: string }): Promise<{ enterpriseName: string }>;
  /** Create or replace the policy `policyKey` in the enterprise. Returns the provider's policy name. */
  upsertPolicy(a: { enterpriseName: string; policyKey: string; body: Record<string, unknown> }): Promise<{ providerName: string }>;
  /** The returned qrPayload carries the enrollment token. Callers must show it once and never persist it. */
  createEnrollment(a: {
    enterpriseName: string;
    policyName: string;
    assetId: string;
    durationSeconds: number;
  }): Promise<{ tokenName?: string; qrPayload: string; expiresAt: number }>;
  revokeEnrollment(a: { tokenName: string }): Promise<void>;
  listDevices(a: { enterpriseName: string; pageToken?: string; pageSize?: number }): Promise<{
    devices: NormalizedDevice[];
    nextPageToken?: string;
  }>;
  getDevice(a: { deviceName: string }): Promise<NormalizedDevice | null>;
  issueCommand(a: { deviceName: string; type: ProviderCommandType; params?: CommandParams }): Promise<{ operation?: string }>;
  /** Factory reset. The device disappears from the provider. */
  wipe(a: { deviceName: string; params?: WipeParams }): Promise<{ operation?: string }>;
}


export function providerName(env: Env = processEnv()): ProviderName {
  return env.MDM_PROVIDER === "amapi" ? "amapi" : "fake";
}

export function getProvider(env: Env = processEnv()): MdmProvider {
  return providerName(env) === "amapi" ? createAmapiProvider({ env }) : createFakeProvider();
}
