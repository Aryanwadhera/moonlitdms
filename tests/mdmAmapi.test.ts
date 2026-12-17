import { exportPKCS8, generateKeyPair, jwtVerify, decodeProtectedHeader } from "jose";
import { describe, expect, it } from "vitest";
import {
  AmapiError,
  commandBody,
  createAmapiProvider,
  enrollmentTokenBody,
  mintAccessToken,
  normalizeDevice,
  parseEnrollmentAssetId,
  wipeQuery,
} from "../convex/mdm/amapi";
import { keyAgeDays } from "../convex/mdm/status";

// Recorded-shape AMAPI Device JSON (synthetic values, no real identifiers).
const DEVICE_FIXTURE = {
  name: "enterprises/LC0000000/devices/3a1b2c3d4e5f",
  userName: "enterprises/LC0000000/users/1",
  managementMode: "DEVICE_OWNER",
  state: "ACTIVE",
  appliedState: "ACTIVE",
  policyCompliant: false,
  nonComplianceDetails: [
    { settingName: "systemUpdate", nonComplianceReason: "PENDING" },
    { settingName: "applications", nonComplianceReason: "APP_NOT_INSTALLED", packageName: "co.passportos.counter" },
  ],
  enrollmentTime: "2026-12-10T09:00:00.000Z",
  lastStatusReportTime: "2026-12-17T10:30:15.123Z",
  lastPolicySyncTime: "2026-12-17T10:00:00Z",
  policyName: "enterprises/LC0000000/policies/passport-kiosk-v1",
  appliedPolicyName: "enterprises/LC0000000/policies/passport-kiosk-v1",
  enrollmentTokenData: '{"assetId":"kh7abc123"}',
  softwareInfo: { androidVersion: "14", androidBuildNumber: "UP1A", securityPatchLevel: "2026-11-05" },
  hardwareInfo: { serialNumber: "R9XYZ12345", brand: "samsung", model: "SM-T295", manufacturer: "samsung" },
  networkInfo: { imei: "351234567890123", wifiMacAddress: "A4:B5:C6:D7:E8:F9" },
  memoryInfo: { totalRam: "2000000000", totalInternalStorage: "32000000000" },
  powerManagementEvents: [
    { eventType: "BATTERY_LEVEL_COLLECTED", createTime: "2026-12-17T08:00:00Z", batteryLevel: 91 },
    { eventType: "BATTERY_LEVEL_COLLECTED", createTime: "2026-12-17T10:00:00Z", batteryLevel: 64.5 },
    { eventType: "BATTERY_LOW", createTime: "2026-12-17T10:05:00Z" },
  ],
  memoryEvents: [
    { eventType: "INTERNAL_STORAGE_MEASURED", createTime: "2026-12-17T09:00:00Z", byteCount: "20000000000" },
    { eventType: "INTERNAL_STORAGE_MEASURED", createTime: "2026-12-17T10:00:00Z", byteCount: "18500000000" },
    { eventType: "EXTERNAL_STORAGE_DETECTED", createTime: "2026-12-17T10:00:00Z", byteCount: "64000000000" },
  ],
  applicationReports: [
    { packageName: "co.passportos.counter", versionName: "2.1.0", versionCode: 210, state: "INSTALLED" },
    { packageName: "com.android.chrome", versionName: "131.0.1", state: "INSTALLED" },
    { versionName: "ignored: no package name" },
  ],
};

describe("normalizeDevice (AMAPI fixture)", () => {
  it("maps every documented field", () => {
    expect(normalizeDevice(DEVICE_FIXTURE)).toEqual({
      name: "enterprises/LC0000000/devices/3a1b2c3d4e5f",
      state: "ACTIVE",
      lastStatusReportAt: Date.parse("2026-12-17T10:30:15.123Z"),
      lastPolicySyncAt: Date.parse("2026-12-17T10:00:00Z"),
      osVersion: "14",
      securityPatch: "2026-11-05",
      serial: "R9XYZ12345",
      brand: "samsung",
      model: "SM-T295",
      imei: "351234567890123",
      wifiMac: "A4:B5:C6:D7:E8:F9",
      batteryPct: 64.5, // the latest BATTERY_LEVEL_COLLECTED
      batteryAt: Date.parse("2026-12-17T10:00:00Z"),
      storageTotalBytes: 32000000000,
      storageFreeBytes: 18500000000, // the latest INTERNAL_STORAGE_MEASURED
      apps: [
        { packageName: "co.passportos.counter", versionName: "2.1.0", state: "INSTALLED" },
        { packageName: "com.android.chrome", versionName: "131.0.1", state: "INSTALLED" },
      ],
      policyCompliant: false,
      nonCompliance: ["PENDING:systemUpdate", "APP_NOT_INSTALLED:applications"],
      policyName: "enterprises/LC0000000/policies/passport-kiosk-v1",
      assetId: "kh7abc123",
    });
  });

  it("tolerates a sparse device (a Wi-Fi tablet that has not reported yet)", () => {
    expect(normalizeDevice({ name: "enterprises/x/devices/y", state: "PROVISIONING" })).toEqual({
      name: "enterprises/x/devices/y",
      state: "PROVISIONING",
      apps: [],
      nonCompliance: [],
    });
  });

  it("parses assetId from enrollmentTokenData defensively", () => {
    expect(parseEnrollmentAssetId('{"assetId":"a1"}')).toBe("a1");
    expect(parseEnrollmentAssetId("not json")).toBeUndefined();
    expect(parseEnrollmentAssetId('{"assetId":5}')).toBeUndefined();
    expect(parseEnrollmentAssetId(undefined)).toBeUndefined();
  });
});

describe("request builders", () => {
  it("enrollment token body", () => {
    expect(enrollmentTokenBody({ policyName: "enterprises/e/policies/p", assetId: "abc", durationSeconds: 3600 })).toEqual({
      policyName: "enterprises/e/policies/p",
      duration: "3600s",
      oneTimeOnly: true,
      additionalData: '{"assetId":"abc"}',
    });
  });

  it("command bodies", () => {
    expect(commandBody("lock")).toEqual({ type: "LOCK" });
    expect(commandBody("reboot")).toEqual({ type: "REBOOT" });
    expect(commandBody("stop_lost_mode")).toEqual({ type: "STOP_LOST_MODE" });
    expect(commandBody("start_lost_mode", { message: "Call us", phoneNumber: "+1555" })).toEqual({
      type: "START_LOST_MODE",
      startLostModeParams: { lostMessage: { defaultMessage: "Call us" }, lostPhoneNumber: { defaultMessage: "+1555" } },
    });
    expect(commandBody("clear_app_data", { packageNames: ["a.b"] })).toEqual({ type: "CLEAR_APP_DATA", clearAppsDataParams: { packageNames: ["a.b"] } });
  });

  it("wipe query", () => {
    expect(wipeQuery()).toBe("");
    expect(wipeQuery({ reason: "lost device", preserveResetProtection: true })).toBe("?wipeReasonMessage=lost+device&wipeDataFlags=PRESERVE_RESET_PROTECTION_DATA");
  });

  it("keyAgeDays only from AMAPI_KEY_CREATED_AT", () => {
    const now = Date.parse("2026-12-17T00:00:00Z");
    expect(keyAgeDays(undefined, now)).toBeUndefined();
    expect(keyAgeDays("garbage", now)).toBeUndefined();
    expect(keyAgeDays("2026-09-18", now)).toBe(90);
  });
});

// A throwaway service account, generated at test time.
async function makeServiceAccount() {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const sa = { client_email: "test-sa@example-project.iam.gserviceaccount.com", private_key: await exportPKCS8(privateKey), project_id: "example-project" };
  return { sa, publicKey, b64: btoa(JSON.stringify(sa)) };
}

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
function mockFetch(handler: (c: Call) => { status?: number; json?: unknown }) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    const c: Call = { url: String(url), method: init.method ?? "GET", headers: (init.headers ?? {}) as Record<string, string>, body: init.body as string | undefined };
    calls.push(c);
    const r = handler(c);
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("AMAPI client (mocked fetch, no network)", () => {
  it("mints an RS256 jwt-bearer assertion for the androidmanagement scope", async () => {
    const { sa, publicKey } = await makeServiceAccount();
    const { f, calls } = mockFetch(() => ({ json: { access_token: "at-1" } }));
    const token = await mintAccessToken(sa, f);
    expect(token).toBe("at-1");
    expect(calls[0].url).toBe("https://oauth2.googleapis.com/token");
    const form = new URLSearchParams(calls[0].body);
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const assertion = form.get("assertion")!;
    expect(decodeProtectedHeader(assertion).alg).toBe("RS256");
    const { payload } = await jwtVerify(assertion, publicKey, { audience: "https://oauth2.googleapis.com/token", issuer: sa.client_email });
    expect(payload.scope).toBe("https://www.googleapis.com/auth/androidmanagement");
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(3600);
  });

  it("calls the documented endpoints and caches the token within one provider instance", async () => {
    const { b64 } = await makeServiceAccount();
    const { f, calls } = mockFetch((c) => {
      if (c.url.startsWith("https://oauth2")) return { json: { access_token: "at-2" } };
      if (c.url.includes("/signupUrls")) return { json: { name: "signupUrls/C1", url: "https://enterprise.google.com/signup/x" } };
      if (c.url.includes("/enterprises?")) return { json: { name: "enterprises/LC1" } };
      if (c.url.includes("/enrollmentTokens")) return { json: { name: "enterprises/LC1/enrollmentTokens/T1", value: "SECRETVALUE", qrCode: '{"qr":1}', expirationTimestamp: "2026-12-17T11:00:00Z" } };
      if (c.url.endsWith(":issueCommand")) return { json: { name: "enterprises/LC1/devices/d/operations/o1" } };
      if (c.url.includes("/devices?")) return { json: { devices: [DEVICE_FIXTURE], nextPageToken: "NEXT" } };
      return { json: {} };
    });
    const p = createAmapiProvider({ env: { AMAPI_SERVICE_ACCOUNT_JSON: b64 }, fetch: f });

    const s = await p.createSignupUrl({ callbackUrl: "https://mymoonlit.example/cb", adminEmail: "a@example.com" });
    expect(s).toEqual({ signupUrl: "https://enterprise.google.com/signup/x", signupUrlName: "signupUrls/C1" });
    expect(calls[1].url).toBe("https://androidmanagement.googleapis.com/v1/signupUrls?projectId=example-project&callbackUrl=https%3A%2F%2Fmymoonlit.example%2Fcb&adminEmail=a%40example.com");
    expect(calls[1].method).toBe("POST");
    expect(calls[1].headers.authorization).toBe("Bearer at-2");

    expect(await p.createEnterprise({ signupUrlName: "signupUrls/C1", enterpriseToken: "ET" })).toEqual({ enterpriseName: "enterprises/LC1" });
    expect(calls[2].url).toBe("https://androidmanagement.googleapis.com/v1/enterprises?projectId=example-project&signupUrlName=signupUrls%2FC1&enterpriseToken=ET");

    await p.upsertPolicy({ enterpriseName: "enterprises/LC1", policyKey: "k", body: { a: 1 } });
    expect(calls[3]).toMatchObject({ method: "PATCH", url: "https://androidmanagement.googleapis.com/v1/enterprises/LC1/policies/k", body: '{"a":1}' });

    const e = await p.createEnrollment({ enterpriseName: "enterprises/LC1", policyName: "enterprises/LC1/policies/k", assetId: "AID", durationSeconds: 3600 });
    expect(e).toEqual({ tokenName: "enterprises/LC1/enrollmentTokens/T1", qrPayload: '{"qr":1}', expiresAt: Date.parse("2026-12-17T11:00:00Z") });
    expect(JSON.parse(calls[4].body!)).toMatchObject({ duration: "3600s", oneTimeOnly: true, additionalData: '{"assetId":"AID"}' });

    const page = await p.listDevices({ enterpriseName: "enterprises/LC1", pageSize: 50 });
    expect(page.nextPageToken).toBe("NEXT");
    expect(page.devices[0].serial).toBe("R9XYZ12345");
    expect(calls[5].url).toBe("https://androidmanagement.googleapis.com/v1/enterprises/LC1/devices?pageSize=50");

    expect(await p.issueCommand({ deviceName: "enterprises/LC1/devices/d", type: "reboot" })).toEqual({ operation: "enterprises/LC1/devices/d/operations/o1" });
    await p.wipe({ deviceName: "enterprises/LC1/devices/d", params: { reason: "r" } });
    expect(calls[7]).toMatchObject({ method: "DELETE", url: "https://androidmanagement.googleapis.com/v1/enterprises/LC1/devices/d?wipeReasonMessage=r" });
    await p.revokeEnrollment({ tokenName: "enterprises/LC1/enrollmentTokens/T1" });
    expect(calls[8]).toMatchObject({ method: "DELETE" });

    expect(calls.filter((c) => c.url.startsWith("https://oauth2"))).toHaveLength(1); // one token per provider instance
  });

  it("getDevice returns null on 404 and errors never include the token", async () => {
    const { b64 } = await makeServiceAccount();
    const { f } = mockFetch((c) => {
      if (c.url.startsWith("https://oauth2")) return { json: { access_token: "at-secret" } };
      if (c.url.endsWith("/missing")) return { status: 404, json: { error: { message: "not found" } } };
      return { status: 403, json: { error: { message: "Permission denied" } } };
    });
    const p = createAmapiProvider({ env: { AMAPI_SERVICE_ACCOUNT_JSON: b64 }, fetch: f });
    expect(await p.getDevice({ deviceName: "enterprises/e/devices/missing" })).toBeNull();
    const err = await p.listDevices({ enterpriseName: "enterprises/e" }).catch((e) => e);
    expect(err).toBeInstanceOf(AmapiError);
    expect(err.message).toBe("AMAPI 403: Permission denied");
    expect(err.message).not.toContain("at-secret");
  });

  it("fails clearly without a service account", async () => {
    const p = createAmapiProvider({ env: {}, fetch: mockFetch(() => ({})).f });
    await expect(p.listDevices({ enterpriseName: "enterprises/e" })).rejects.toThrow(/AMAPI_SERVICE_ACCOUNT_JSON/);
  });
});
