import type {
  CommandParams,
  MdmProvider,
  NormalizedDevice,
  ProviderCommandType,
  WipeParams,
} from "./provider";

// Deterministic in-memory provider for dev, preview and tests. State lives in module scope (per isolate),
// so tests can seed devices and inspect what the engine asked the provider to do.

export const FAKE_ENTERPRISE = "enterprises/fake";

type FakeToken = { name: string; value: string; assetId: string; policyName: string; expiresAt: number; revoked: boolean };

export type FakeState = {
  devices: Map<string, NormalizedDevice>;
  tokens: Map<string, FakeToken>;
  policies: Map<string, Record<string, unknown>>;
  commands: { deviceName: string; type: string; params?: CommandParams; operation: string }[];
  wipes: { deviceName: string; params?: WipeParams }[];
  signupUrls: string[];
  enterpriseTokens: string[];
  failNext?: string; // the next provider call throws this message
  counter: number;
};

function fresh(): FakeState {
  return {
    devices: new Map(),
    tokens: new Map(),
    policies: new Map(),
    commands: [],
    wipes: [],
    signupUrls: [],
    enterpriseTokens: [],
    failNext: undefined,
    counter: 0,
  };
}

export const fakeState: FakeState = fresh();

export function resetFake() {
  Object.assign(fakeState, fresh());
}

function pad(n: number) {
  return String(n).padStart(4, "0");
}

/** Seed a device into the fake MDM. Only `name` is required. */
export function seedFakeDevice(partial: Partial<NormalizedDevice> & { name: string }): NormalizedDevice {
  const d: NormalizedDevice = { state: "ACTIVE", apps: [], nonCompliance: [], ...partial };
  fakeState.devices.set(d.name, d);
  return d;
}

/** Simulate a tablet scanning an enrollment QR: creates the device carrying the token's assetId. */
export function simulateFakeEnrollment(
  tokenName: string,
  hw: { serial?: string; imei?: string; wifiMac?: string; model?: string; brand?: string; at?: number },
): NormalizedDevice {
  const tok = fakeState.tokens.get(tokenName);
  if (!tok || tok.revoked) throw new Error("fake: unknown or revoked enrollment token");
  fakeState.counter += 1;
  const at = hw.at ?? Date.now();
  return seedFakeDevice({
    name: `${FAKE_ENTERPRISE}/devices/enrolled${pad(fakeState.counter)}`,
    serial: hw.serial,
    imei: hw.imei,
    wifiMac: hw.wifiMac,
    model: hw.model,
    brand: hw.brand,
    assetId: tok.assetId,
    policyName: tok.policyName,
    lastStatusReportAt: at,
    lastPolicySyncAt: at,
    osVersion: "14",
    policyCompliant: true,
  });
}

function maybeFail() {
  if (fakeState.failNext) {
    const m = fakeState.failNext;
    fakeState.failNext = undefined;
    throw new Error(m);
  }
}

export function createFakeProvider(): MdmProvider {
  const s = fakeState;
  return {
    name: "fake",
    async createSignupUrl({ callbackUrl }) {
      maybeFail();
      s.counter += 1;
      const signupUrlName = `signupUrls/fake${pad(s.counter)}`;
      s.signupUrls.push(signupUrlName);
      return {
        signupUrl: `https://fake.mdm.invalid/signup/${signupUrlName.split("/")[1]}?callback=${encodeURIComponent(callbackUrl)}`,
        signupUrlName,
      };
    },
    async createEnterprise({ enterpriseToken }) {
      maybeFail();
      // Does not validate signupUrlName: the fake connect flow keeps no signup state (a stored row would mean "connected").
      s.enterpriseTokens.push(enterpriseToken);
      return { enterpriseName: FAKE_ENTERPRISE };
    },
    async upsertPolicy({ enterpriseName, policyKey, body }) {
      maybeFail();
      s.policies.set(policyKey, JSON.parse(JSON.stringify(body)));
      return { providerName: `${enterpriseName}/policies/${policyKey}` };
    },
    async createEnrollment({ policyName, assetId, durationSeconds }) {
      maybeFail();
      s.counter += 1;
      const name = `${FAKE_ENTERPRISE}/enrollmentTokens/tok${pad(s.counter)}`;
      const value = `FAKE-TOKEN-${pad(s.counter)}`;
      const expiresAt = Date.now() + durationSeconds * 1000;
      s.tokens.set(name, { name, value, assetId, policyName, expiresAt, revoked: false });
      const qrPayload = JSON.stringify({
        "android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME": "fake/.DeviceAdmin",
        "android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE": { "fake.EXTRA_ENROLLMENT_TOKEN": value },
      });
      return { tokenName: name, qrPayload, expiresAt };
    },
    async revokeEnrollment({ tokenName }) {
      maybeFail();
      const t = s.tokens.get(tokenName);
      if (t) t.revoked = true;
    },
    async listDevices({ pageToken, pageSize }) {
      maybeFail();
      const all = [...s.devices.values()].sort((a, b) => a.name.localeCompare(b.name));
      const start = pageToken ? Number(pageToken) : 0;
      const size = pageSize ?? 100;
      const devices = all.slice(start, start + size).map((d) => JSON.parse(JSON.stringify(d)) as NormalizedDevice);
      const next = start + size < all.length ? String(start + size) : undefined;
      return { devices, nextPageToken: next };
    },
    async getDevice({ deviceName }) {
      maybeFail();
      const d = s.devices.get(deviceName);
      return d ? (JSON.parse(JSON.stringify(d)) as NormalizedDevice) : null;
    },
    async issueCommand({ deviceName, type, params }: { deviceName: string; type: ProviderCommandType; params?: CommandParams }) {
      maybeFail();
      if (!s.devices.has(deviceName)) throw new Error("fake: device not found");
      const operation = `${deviceName}/operations/op${pad(s.commands.length + 1)}`;
      s.commands.push({ deviceName, type, params, operation });
      return { operation };
    },
    async wipe({ deviceName, params }) {
      maybeFail();
      if (!s.devices.has(deviceName)) throw new Error("fake: device not found");
      s.devices.delete(deviceName);
      s.wipes.push({ deviceName, params });
      return { operation: undefined };
    },
  };
}
