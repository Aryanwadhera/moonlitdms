import { SignJWT, importPKCS8 } from "jose";
import type {
  CommandParams,
  MdmProvider,
  NormalizedDevice,
  ProviderCommandType,
  WipeParams,
} from "./provider";
import { processEnv, type Env } from "./env";

// Android Management API (AMAPI) provider. Prod only (MDM_PROVIDER=amapi).
// Pure functions (normalizeDevice, command/policy/token builders) are unit-tested with recorded JSON fixtures.
// The OAuth access token is minted per provider instance (= per action run), kept in memory, never stored or logged.

export const AMAPI_BASE = "https://androidmanagement.googleapis.com/v1";
export const AMAPI_SCOPE = "https://www.googleapis.com/auth/androidmanagement";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";

type Json = Record<string, any>;

// ---------- normalization (pure) ----------

function ms(t: unknown): number | undefined {
  if (typeof t !== "string") return undefined;
  const n = Date.parse(t);
  return Number.isFinite(n) ? n : undefined;
}

function num(x: unknown): number | undefined {
  if (x === undefined || x === null || x === "") return undefined;
  const n = Number(x); // AMAPI int64 values arrive as strings
  return Number.isFinite(n) ? n : undefined;
}

function str(x: unknown): string | undefined {
  return typeof x === "string" && x.length > 0 ? x : undefined;
}

function latest<T extends { createTime?: string }>(events: T[] | undefined, type: string): T | undefined {
  if (!Array.isArray(events)) return undefined;
  let best: T | undefined;
  for (const e of events as (T & { eventType?: string })[]) {
    if (e.eventType !== type) continue;
    if (!best || (ms(e.createTime) ?? 0) >= (ms(best.createTime) ?? 0)) best = e;
  }
  return best;
}

export function parseEnrollmentAssetId(enrollmentTokenData: unknown): string | undefined {
  if (typeof enrollmentTokenData !== "string") return undefined;
  try {
    const j = JSON.parse(enrollmentTokenData);
    return j && typeof j.assetId === "string" && j.assetId ? j.assetId : undefined;
  } catch {
    return undefined;
  }
}

function strip<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/** AMAPI Device JSON -> NormalizedDevice. Never throws on missing fields. */
export function normalizeDevice(raw: Json): NormalizedDevice {
  const battery = latest<Json>(raw.powerManagementEvents, "BATTERY_LEVEL_COLLECTED");
  const storage = latest<Json>(raw.memoryEvents, "INTERNAL_STORAGE_MEASURED");
  const apps = Array.isArray(raw.applicationReports) ? raw.applicationReports : [];
  const nc = Array.isArray(raw.nonComplianceDetails) ? raw.nonComplianceDetails : [];
  return strip({
    name: String(raw.name ?? ""),
    state: str(raw.state),
    lastStatusReportAt: ms(raw.lastStatusReportTime),
    lastPolicySyncAt: ms(raw.lastPolicySyncTime),
    osVersion: str(raw.softwareInfo?.androidVersion),
    securityPatch: str(raw.softwareInfo?.securityPatchLevel),
    serial: str(raw.hardwareInfo?.serialNumber),
    brand: str(raw.hardwareInfo?.brand),
    model: str(raw.hardwareInfo?.model),
    imei: str(raw.networkInfo?.imei),
    wifiMac: str(raw.networkInfo?.wifiMacAddress),
    batteryPct: num(battery?.batteryLevel),
    batteryAt: ms(battery?.createTime),
    storageTotalBytes: num(raw.memoryInfo?.totalInternalStorage),
    storageFreeBytes: num(storage?.byteCount), // INTERNAL_STORAGE_MEASURED.byteCount = free bytes
    apps: apps
      .filter((a: Json) => typeof a?.packageName === "string")
      .slice(0, 500)
      .map((a: Json) => strip({ packageName: a.packageName as string, versionName: str(a.versionName), state: str(a.state) })),
    policyCompliant: typeof raw.policyCompliant === "boolean" ? raw.policyCompliant : undefined,
    nonCompliance: nc
      .slice(0, 50)
      .map((d: Json) => [d.nonComplianceReason, d.settingName].filter((x) => typeof x === "string" && x).join(":"))
      .filter((s: string) => s.length > 0),
    policyName: str(raw.appliedPolicyName) ?? str(raw.policyName),
    assetId: parseEnrollmentAssetId(raw.enrollmentTokenData),
  }) as NormalizedDevice;
}

// ---------- request builders (pure) ----------

export function enrollmentTokenBody(a: { policyName: string; assetId: string; durationSeconds: number }) {
  return {
    policyName: a.policyName,
    duration: `${a.durationSeconds}s`,
    oneTimeOnly: true,
    additionalData: JSON.stringify({ assetId: a.assetId }),
  };
}

export function commandBody(type: ProviderCommandType, params?: CommandParams): Json {
  switch (type) {
    case "lock":
      return { type: "LOCK" };
    case "reboot":
      return { type: "REBOOT" };
    case "stop_lost_mode":
      return { type: "STOP_LOST_MODE" };
    case "start_lost_mode": {
      const p: Json = {};
      if (params?.message) p.lostMessage = { defaultMessage: params.message };
      if (params?.phoneNumber) p.lostPhoneNumber = { defaultMessage: params.phoneNumber };
      if (params?.organization) p.lostOrganization = { defaultMessage: params.organization };
      return { type: "START_LOST_MODE", startLostModeParams: p };
    }
    case "clear_app_data":
      return { type: "CLEAR_APP_DATA", clearAppsDataParams: { packageNames: params?.packageName ? [params.packageName] : [] } };
  }
}

export function wipeQuery(params?: WipeParams): string {
  const q = new URLSearchParams();
  if (params?.reason) q.set("wipeReasonMessage", params.reason.slice(0, 200));
  if (params?.preserveResetProtection) q.append("wipeDataFlags", "PRESERVE_RESET_PROTECTION_DATA");
  const s = q.toString();
  return s ? `?${s}` : "";
}

// ---------- auth ----------

export type ServiceAccount = { client_email: string; private_key: string; token_uri?: string; project_id?: string };

export function parseServiceAccount(b64: string | undefined): ServiceAccount {
  if (!b64) throw new Error("AMAPI_SERVICE_ACCOUNT_JSON is not set");
  let j: any;
  try {
    j = JSON.parse(atob(b64));
  } catch {
    throw new Error("AMAPI_SERVICE_ACCOUNT_JSON is not valid base64 JSON");
  }
  if (!j?.client_email || !j?.private_key) throw new Error("AMAPI_SERVICE_ACCOUNT_JSON is missing client_email or private_key");
  return j;
}

export async function mintAccessToken(
  sa: ServiceAccount,
  fetchFn: typeof fetch,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const tokenUri = sa.token_uri ?? DEFAULT_TOKEN_URI;
  const key = await importPKCS8(sa.private_key, "RS256");
  const assertion = await new SignJWT({ scope: AMAPI_SCOPE })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(sa.client_email)
    .setSubject(sa.client_email)
    .setAudience(tokenUri)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + 50 * 60)
    .sign(key);
  const res = await fetchFn(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
  });
  if (!res.ok) throw new AmapiError(res.status, "OAuth token request failed");
  const j = (await res.json()) as { access_token?: string };
  if (!j.access_token) throw new AmapiError(500, "OAuth response had no access_token");
  return j.access_token;
}

export class AmapiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(`AMAPI ${status}: ${message}`);
  }
}

// ---------- client ----------

export function createAmapiProvider(opts: { env?: Env; fetch?: typeof fetch; now?: () => number } = {}): MdmProvider {
  const env = opts.env ?? processEnv();
  const fetchFn: typeof fetch = opts.fetch ?? ((...a) => fetch(...a));
  let sa: ServiceAccount | undefined;
  let token: string | undefined; // in memory for this provider instance only

  const projectId = () => {
    sa ??= parseServiceAccount(env.AMAPI_SERVICE_ACCOUNT_JSON);
    const p = env.AMAPI_PROJECT_ID ?? sa.project_id;
    if (!p) throw new Error("AMAPI project id unknown (set AMAPI_PROJECT_ID)");
    return p;
  };

  async function call(method: string, path: string, body?: unknown): Promise<Json> {
    if (!token) {
      sa ??= parseServiceAccount(env.AMAPI_SERVICE_ACCOUNT_JSON);
      token = await mintAccessToken(sa, fetchFn);
    }
    const res = await fetchFn(`${AMAPI_BASE}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: Json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      /* non-JSON body */
    }
    if (!res.ok) throw new AmapiError(res.status, typeof json.error?.message === "string" ? json.error.message.slice(0, 300) : "request failed");
    return json;
  }

  return {
    name: "amapi",
    async createSignupUrl({ callbackUrl, adminEmail }) {
      const q = new URLSearchParams({ projectId: projectId(), callbackUrl });
      if (adminEmail) q.set("adminEmail", adminEmail);
      const r = await call("POST", `signupUrls?${q}`);
      return { signupUrl: r.url, signupUrlName: r.name };
    },
    async createEnterprise({ signupUrlName, enterpriseToken }) {
      const q = new URLSearchParams({ projectId: projectId(), signupUrlName, enterpriseToken });
      const body: Json = { enterpriseDisplayName: "Moonlit" };
      if (env.AMAPI_PUBSUB_TOPIC) {
        body.pubsubTopic = env.AMAPI_PUBSUB_TOPIC;
        body.enabledNotificationTypes = ["ENROLLMENT", "STATUS_REPORT", "COMMAND"];
      }
      const r = await call("POST", `enterprises?${q}`, body);
      return { enterpriseName: r.name };
    },
    async upsertPolicy({ enterpriseName, policyKey, body }) {
      const name = `${enterpriseName}/policies/${policyKey}`;
      await call("PATCH", name, body);
      return { providerName: name };
    },
    async createEnrollment({ enterpriseName, policyName, assetId, durationSeconds }) {
      const r = await call("POST", `${enterpriseName}/enrollmentTokens`, enrollmentTokenBody({ policyName, assetId, durationSeconds }));
      if (typeof r.qrCode !== "string") throw new AmapiError(500, "enrollment token response had no qrCode");
      return { tokenName: r.name, qrPayload: r.qrCode, expiresAt: ms(r.expirationTimestamp) ?? Date.now() + durationSeconds * 1000 };
    },
    async revokeEnrollment({ tokenName }) {
      try {
        await call("DELETE", tokenName);
      } catch (e) {
        if (e instanceof AmapiError && e.status === 404) return; // already expired or consumed
        throw e;
      }
    },
    async listDevices({ enterpriseName, pageToken, pageSize }) {
      const q = new URLSearchParams({ pageSize: String(pageSize ?? 100) });
      if (pageToken) q.set("pageToken", pageToken);
      const r = await call("GET", `${enterpriseName}/devices?${q}`);
      const devices = (Array.isArray(r.devices) ? r.devices : []).map(normalizeDevice);
      return { devices, nextPageToken: str(r.nextPageToken) };
    },
    async getDevice({ deviceName }) {
      try {
        return normalizeDevice(await call("GET", deviceName));
      } catch (e) {
        if (e instanceof AmapiError && e.status === 404) return null;
        throw e;
      }
    },
    async issueCommand({ deviceName, type, params }) {
      const r = await call("POST", `${deviceName}:issueCommand`, commandBody(type, params));
      return { operation: str(r.name) };
    },
    async wipe({ deviceName, params }) {
      const r = await call("DELETE", `${deviceName}${wipeQuery(params)}`);
      return { operation: str(r.name) };
    },
  };
}
