import { beforeEach, describe, expect, it } from "vitest";
import { internal } from "../convex/_generated/api";
import { fakeState, simulateFakeEnrollment } from "../convex/mdm/fake";
import { buildKioskPolicy, changedTopLevelKeys, kioskPackageOf } from "../convex/mdm/policies";
import { admin, connect, dump, getDevice, mkDevice, setup, type T } from "./mdmSetup";

let t: T;
beforeEach(() => {
  t = setup();
});

describe("connect", () => {
  it("rejects a callbackUrl outside MYMOONLIT_ORIGIN", async () => {
    for (const bad of ["https://evil.example/cb", "https://mymoonlit.example.evil.com/cb", "http://mymoonlit.example/cb", "nonsense"]) {
      await expect(t.action(internal.mdm.connect.start, { actor: admin, args: { callbackUrl: bad } })).rejects.toThrow(/MyMoonlit origin/);
    }
  });

  it("is not connected until finish, then stores the enterprise name and seeds the policy", async () => {
    expect(await t.query(internal.mdm.status.status, { actor: admin, args: {} })).toMatchObject({ provider: "fake", connected: false });
    const { signupUrl } = await t.action(internal.mdm.connect.start, { actor: admin, args: { callbackUrl: "https://mymoonlit.example/s" } });
    expect(signupUrl).toContain("fake.mdm.invalid");
    expect((await t.query(internal.mdm.status.status, { actor: admin, args: {} })).connected).toBe(false);
    const r = await t.action(internal.mdm.connect.finish, { actor: admin, args: { enterpriseToken: "tok" } });
    expect(r.enterpriseName).toBe("enterprises/fake");
    expect(await t.query(internal.mdm.status.status, { actor: admin, args: {} })).toMatchObject({ connected: true, enterpriseName: "enterprises/fake" });
    expect(fakeState.policies.has("passport-kiosk-v1")).toBe(true);
  });

  it("refuses to re-point a connected enterprise unless reconnect is true", async () => {
    await connect(t);
    const cb = "https://mymoonlit.example/s";
    await expect(t.action(internal.mdm.connect.start, { actor: admin, args: { callbackUrl: cb } })).rejects.toThrow(/already connected/);
    await expect(t.action(internal.mdm.connect.finish, { actor: admin, args: { enterpriseToken: "tok2" } })).rejects.toThrow(/already connected/);
    await t.action(internal.mdm.connect.start, { actor: admin, args: { callbackUrl: cb, reconnect: true } });
    expect((await t.action(internal.mdm.connect.finish, { actor: admin, args: { enterpriseToken: "tok2", reconnect: true } })).enterpriseName).toBe("enterprises/fake");
  });

  it("status: keyAgeDays comes only from AMAPI_KEY_CREATED_AT", async () => {
    const env = (globalThis as any).process.env;
    expect((await t.query(internal.mdm.status.status, { actor: admin, args: {} })).keyAgeDays).toBeUndefined();
    env.AMAPI_KEY_CREATED_AT = new Date(Date.now() - 12.5 * 86400000).toISOString();
    expect((await t.query(internal.mdm.status.status, { actor: admin, args: {} })).keyAgeDays).toBe(12);
    delete env.AMAPI_KEY_CREATED_AT;
  });

  it("ops that need a provider throw MDM_UNAVAILABLE while not connected", async () => {
    const id = await mkDevice(t);
    await expect(t.action(internal.mdm.enroll.create, { actor: admin, args: { deviceId: id, policyKey: "passport-kiosk-v1" } })).rejects.toThrow(/not connected/);
    await expect(t.query(internal.mdm.status.snapshotGet, { actor: admin, args: { deviceId: id } })).rejects.toThrow(/not connected/);
    await expect(t.query(internal.mdm.status.unmatchedList, { actor: admin, args: {} })).rejects.toThrow(/not connected/);
  });
});

describe("enroll", () => {
  it("returns the QR once and stores metadata only (no token value, no QR) anywhere", async () => {
    await connect(t);
    const id = await mkDevice(t);
    const r = await t.action(internal.mdm.enroll.create, { actor: admin, args: { deviceId: id, policyKey: "passport-kiosk-v1", durationMinutes: 30 } });
    const token = [...fakeState.tokens.values()][0].value;
    expect(r.qrPayload).toContain(token);
    expect(r.expiresAt).toBeGreaterThan(Date.now());
    expect(r.expiresAt).toBeLessThanOrEqual(Date.now() + 30 * 60 * 1000 + 1000);

    const all = await dump(t);
    const text = JSON.stringify(all);
    expect(text).not.toContain(token);
    expect(text).not.toContain("EXTRA_ENROLLMENT_TOKEN");
    expect(text).not.toContain(r.qrPayload);
    const [row] = all.mdmEnrollments as any[];
    expect(Object.keys(row).sort()).toEqual(
      ["_creationTime", "_id", "createdAt", "createdBySub", "deviceId", "expiresAt", "oneTimeUse", "policyKey", "providerTokenName"].sort(),
    );
    expect(row.oneTimeUse).toBe(true);
    expect((all.auditLog as any[]).map((a) => a.action)).toContain("mdm.enroll.create");
    // the provider got the asset id so the device can be bound after enrollment
    expect([...fakeState.tokens.values()][0].assetId).toBe(id);
  });

  it("caps the duration at 60 minutes and rejects retired or unknown devices", async () => {
    await connect(t);
    const id = await mkDevice(t);
    await expect(t.action(internal.mdm.enroll.create, { actor: admin, args: { deviceId: id, policyKey: "passport-kiosk-v1", durationMinutes: 61 } })).rejects.toThrow(/between 1 and 60/);
    const retired = await mkDevice(t, { status: "retired", retiredAt: 1 });
    await expect(t.action(internal.mdm.enroll.create, { actor: admin, args: { deviceId: retired, policyKey: "passport-kiosk-v1" } })).rejects.toThrow(/retired/);
    await expect(t.action(internal.mdm.enroll.create, { actor: admin, args: { deviceId: id, policyKey: "nope" } })).rejects.toThrow(/Policy not found/);
  });

  it("revoke deletes the token at the provider, is idempotent and audited", async () => {
    await connect(t);
    const id = await mkDevice(t);
    const r = await t.action(internal.mdm.enroll.create, { actor: admin, args: { deviceId: id, policyKey: "passport-kiosk-v1" } });
    await t.action(internal.mdm.enroll.revoke, { actor: admin, args: { enrollmentId: r.enrollmentId as any } });
    await t.action(internal.mdm.enroll.revoke, { actor: admin, args: { enrollmentId: r.enrollmentId as any } });
    expect([...fakeState.tokens.values()][0].revoked).toBe(true);
    const all = await dump(t);
    expect((all.mdmEnrollments as any[])[0].revokedAt).toBeTypeOf("number");
    expect((all.auditLog as any[]).filter((a) => a.action === "mdm.enroll.revoke")).toHaveLength(1);
  });

  it("full flow: enroll, tablet scans, notification binds the asset and consumes the enrollment", async () => {
    await connect(t);
    const id = await mkDevice(t, { serial: "TAB-7" });
    await t.action(internal.mdm.enroll.create, { actor: admin, args: { deviceId: id, policyKey: "passport-kiosk-v1" } });
    const tokenName = [...fakeState.tokens.keys()][0];
    const hw = simulateFakeEnrollment(tokenName, { serial: "TAB-7", imei: "35111", wifiMac: "aa:aa:aa:aa:aa:aa" });
    await t.mutation(internal.mdm.sync.ingest, { provider: "fake", device: hw });
    expect(await getDevice(t, id)).toMatchObject({ mdmDeviceName: hw.name, imei: "35111", mdmPolicyKey: "passport-kiosk-v1" });
    expect(((await dump(t)).mdmEnrollments as any[])[0].consumedAt).toBeTypeOf("number");
    await expect(t.action(internal.mdm.enroll.revoke, { actor: admin, args: { enrollmentId: ((await dump(t)).mdmEnrollments as any[])[0]._id } })).rejects.toThrow(/already used/);
  });
});

describe("policies", () => {
  const upd = (args: any) => t.action(internal.mdm.policies.update, { actor: admin, args });

  it("seeds passport-kiosk-v1 on list/get with the documented fields", async () => {
    const { items } = await t.mutation(internal.mdm.policies.list, { actor: admin, args: {} });
    expect(items).toHaveLength(1);
    const p = await t.mutation(internal.mdm.policies.get, { actor: admin, args: { key: "passport-kiosk-v1" } });
    expect(p.version).toBe(1);
    const b = p.body as any;
    expect(kioskPackageOf(b)).toBe("co.passportos.counter");
    expect(b).toMatchObject({
      keyguardDisabled: true,
      factoryResetDisabled: true,
      safeBootDisabled: true,
      usbFileTransferDisabled: true,
      addUserDisabled: true,
      systemUpdate: { type: "WINDOWED", startMinutes: 120, endMinutes: 300 },
      advancedSecurityOverrides: { developerSettings: "DEVELOPER_SETTINGS_DISABLED" },
    });
    expect(b.applications).toHaveLength(1); // no Chrome unless it is the web-app variant
    expect(Object.values(b.statusReportingSettings).every((x) => x === true)).toBe(true);
    await expect(t.mutation(internal.mdm.policies.get, { actor: admin, args: { key: "nope" } })).rejects.toThrow(/not found/);
  });

  it("template: web-app variant adds Chrome FORCE_INSTALLED; custom package is honored", () => {
    const web = buildKioskPolicy({ kioskPackage: "com.google.enterprise.webapp.abc", webApp: true }) as any;
    expect(web.applications).toEqual([
      expect.objectContaining({ packageName: "com.google.enterprise.webapp.abc", installType: "KIOSK" }),
      { packageName: "com.android.chrome", installType: "FORCE_INSTALLED" },
    ]);
    expect(kioskPackageOf(buildKioskPolicy({ kioskPackage: "x.y.z" }))).toBe("x.y.z");
  });

  it("update requires the typed key and a reason, then bumps the version, patches the provider and audits key names", async () => {
    await connect(t);
    const cur = (await t.mutation(internal.mdm.policies.get, { actor: admin, args: { key: "passport-kiosk-v1" } })).body as any;
    const body = { ...cur, factoryResetDisabled: false, screenCaptureDisabled: true };
    await expect(upd({ key: "passport-kiosk-v1", body, reason: "r", confirm: { assetTagOrKey: "wrong" } })).rejects.toThrow(/confirm/);
    await expect(upd({ key: "passport-kiosk-v1", body, reason: " ", confirm: { assetTagOrKey: "passport-kiosk-v1" } })).rejects.toThrow(/reason/);
    await expect(upd({ key: "passport-kiosk-v1", body: cur, reason: "r", confirm: { assetTagOrKey: "passport-kiosk-v1" } })).rejects.toThrow(/no changes/);
    expect((await t.mutation(internal.mdm.policies.get, { actor: admin, args: { key: "passport-kiosk-v1" } })).version).toBe(1);

    const r = await upd({ key: "passport-kiosk-v1", body, reason: "allow screenshots", confirm: { assetTagOrKey: "passport-kiosk-v1" } });
    expect(r).toEqual({ key: "passport-kiosk-v1", version: 2, changedKeys: ["factoryResetDisabled", "screenCaptureDisabled"] });
    expect((fakeState.policies.get("passport-kiosk-v1") as any).screenCaptureDisabled).toBe(true);
    const log = ((await dump(t)).auditLog as any[]).find((a) => a.action === "mdm.policy.update");
    expect(log.meta.changedKeys).toEqual(["factoryResetDisabled", "screenCaptureDisabled"]);
    expect(JSON.stringify(log.meta)).not.toContain("true"); // names only, never values
  });

  it("does not bump the version when the provider rejects the patch", async () => {
    await connect(t);
    const cur = (await t.mutation(internal.mdm.policies.get, { actor: admin, args: { key: "passport-kiosk-v1" } })).body as any;
    fakeState.failNext = "google said no";
    await expect(upd({ key: "passport-kiosk-v1", body: { ...cur, keyguardDisabled: false }, reason: "r", confirm: { assetTagOrKey: "passport-kiosk-v1" } })).rejects.toThrow(/google said no/);
    expect((await t.mutation(internal.mdm.policies.get, { actor: admin, args: { key: "passport-kiosk-v1" } })).version).toBe(1);
  });

  it("changedTopLevelKeys only reports differing top-level names", () => {
    expect(changedTopLevelKeys({ a: 1, b: { c: 1 } }, { a: 1, b: { c: 2 }, d: 1 })).toEqual(["b", "d"]);
  });
});
