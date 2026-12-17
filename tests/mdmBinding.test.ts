import { beforeEach, describe, expect, it } from "vitest";
import { internal } from "../convex/_generated/api";
import { seedFakeDevice, fakeState } from "../convex/mdm/fake";
import type { NormalizedDevice } from "../convex/mdm/provider";
import { admin, connect, getDevice, mkDevice, setup, type T } from "./mdmSetup";

const dev = (o: Partial<NormalizedDevice> & { name: string }): NormalizedDevice => ({ apps: [], nonCompliance: [], ...o });
const ingest = (t: T, device: NormalizedDevice) => t.mutation(internal.mdm.sync.ingest, { provider: "fake", device });
const snapOf = (t: T, deviceId: any) => t.run((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).first());
const unmatched = (t: T) => t.run((ctx) => ctx.db.query("mdmUnmatched").collect());

let t: T;
beforeEach(() => {
  t = setup();
});

describe("ingest binding rules", () => {
  it("binds by serial (case and whitespace insensitive) and fills empty imei and wifiMac", async () => {
    const id = await mkDevice(t, { serial: "AB 123" });
    const r = await ingest(t, dev({ name: "enterprises/fake/devices/a", serial: "ab123", imei: "350000000000001", wifiMac: "AA:BB:CC:DD:EE:FF" }));
    expect(r).toMatchObject({ result: "bound", deviceId: id, identityMismatch: [] });
    const d = await getDevice(t, id);
    expect(d).toMatchObject({ mdmDeviceName: "enterprises/fake/devices/a", mdmProvider: "fake", imei: "350000000000001", wifiMac: "AA:BB:CC:DD:EE:FF" });
    expect(d!.serial).toBe("AB 123"); // never rewritten
  });

  it("matches an existing binding by mdmDeviceName first, even if the serial changed", async () => {
    const id = await mkDevice(t, { mdmDeviceName: "enterprises/fake/devices/a", mdmProvider: "fake" });
    const r = await ingest(t, dev({ name: "enterprises/fake/devices/a", serial: "DIFFERENT", lastStatusReportAt: 5 }));
    expect(r).toMatchObject({ result: "updated", deviceId: id, identityMismatch: ["serial"] });
    expect((await snapOf(t, id))!.identityMismatch).toEqual(["serial"]);
  });

  it("binds by enrollment assetId and consumes the enrollment", async () => {
    await connect(t);
    const id = await mkDevice(t, { serial: "ORIG1" });
    const enr = await t.action(internal.mdm.enroll.create, { actor: admin, args: { deviceId: id, policyKey: "passport-kiosk-v1" } });
    const r = await ingest(t, dev({ name: "enterprises/fake/devices/b", serial: "ORIG1", assetId: id }));
    expect(r).toMatchObject({ result: "bound", deviceId: id });
    const row = await t.run((ctx) => ctx.db.get(enr.enrollmentId as any));
    expect((row as any).consumedAt).toBeTypeOf("number");
  });

  it("records identityMismatch when the asset's serial differs from the hardware serial (never overwrites)", async () => {
    const id = await mkDevice(t, { serial: "LABELED", imei: "111" });
    const r = await ingest(t, dev({ name: "enterprises/fake/devices/c", assetId: id, serial: "REALSERIAL", imei: "222", wifiMac: "aa:bb:cc:00:00:01" }));
    expect(r).toMatchObject({ result: "bound", deviceId: id });
    const d = await getDevice(t, id);
    expect(d).toMatchObject({ serial: "LABELED", imei: "111", wifiMac: "aa:bb:cc:00:00:01" });
    expect((await snapOf(t, id))!.identityMismatch).toEqual(["serial", "imei"]);
  });

  it("sends to unmatched when the asset is found by assetId but the serial belongs to another non-retired asset", async () => {
    const a = await mkDevice(t, { serial: "AAA" });
    const b = await mkDevice(t, { serial: "BBB" });
    const r = await ingest(t, dev({ name: "enterprises/fake/devices/d", assetId: a, serial: "bbb" }));
    expect(r.result).toBe("unmatched");
    const rows = await unmatched(t);
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toMatch(/belongs to ML-/);
    expect((await getDevice(t, a))!.mdmDeviceName).toBeUndefined();
    expect((await getDevice(t, b))!.mdmDeviceName).toBeUndefined();
  });

  it("assetId whose serial belongs to a retired asset still binds (with a mismatch flag)", async () => {
    const a = await mkDevice(t, { serial: "AAA" });
    await mkDevice(t, { serial: "OLD", status: "retired", retiredAt: 1 });
    const r = await ingest(t, dev({ name: "enterprises/fake/devices/e", assetId: a, serial: "old" }));
    expect(r.result).toBe("bound");
    expect((await snapOf(t, a))!.identityMismatch).toEqual(["serial"]);
  });

  it("no match goes to unmatched, repeat sightings update one row, and ignore sticks", async () => {
    const name = "enterprises/fake/devices/z";
    expect((await ingest(t, dev({ name, serial: "NOPE" }))).result).toBe("unmatched");
    expect((await ingest(t, dev({ name, serial: "NOPE" }))).result).toBe("unmatched");
    expect(await unmatched(t)).toHaveLength(1);
    expect((await ingest(t, dev({ name: "enterprises/fake/devices/noserial" }))).result).toBe("unmatched");
    const [row] = (await unmatched(t)).filter((r) => r.providerDeviceName === name);
    await t.mutation(internal.mdm.status.unmatchedResolve, { actor: admin, args: { id: row._id, deviceId: "ignore" } }).catch(() => undefined);
    // not connected yet: resolve is refused, row stays open
    expect((await unmatched(t)).find((r) => r._id === row._id)!.resolvedAt).toBeUndefined();
    await connect(t);
    await t.mutation(internal.mdm.status.unmatchedResolve, { actor: admin, args: { id: row._id, deviceId: "ignore" } });
    expect((await ingest(t, dev({ name, serial: "NOPE" }))).result).toBe("ignored");
  });

  it("does not bind a retired asset by serial", async () => {
    await mkDevice(t, { serial: "GONE", status: "retired", retiredAt: 1 });
    expect((await ingest(t, dev({ name: "enterprises/fake/devices/r", serial: "GONE" }))).result).toBe("unmatched");
  });

  it("serial match on an asset already bound to another MDM device is unmatched", async () => {
    await mkDevice(t, { serial: "TWIN", mdmDeviceName: "enterprises/fake/devices/old", mdmProvider: "fake" });
    const r = await ingest(t, dev({ name: "enterprises/fake/devices/new", serial: "TWIN" }));
    expect(r.result).toBe("unmatched");
    expect((await unmatched(t))[0].reason).toMatch(/already bound/);
  });

  it("does not fill an imei that belongs to another non-retired asset", async () => {
    await mkDevice(t, { imei: "999" });
    const id = await mkDevice(t, { serial: "S9" });
    await ingest(t, dev({ name: "enterprises/fake/devices/i", serial: "S9", imei: "999" }));
    expect((await getDevice(t, id))!.imei).toBeUndefined();
    expect((await snapOf(t, id))!.identityMismatch).toEqual(["imei"]);
  });

  it("an older status report never replaces a newer snapshot", async () => {
    const id = await mkDevice(t, { serial: "S1" });
    const name = "enterprises/fake/devices/s";
    await ingest(t, dev({ name, serial: "S1", lastStatusReportAt: 2000, batteryPct: 80 }));
    await ingest(t, dev({ name, serial: "S1", lastStatusReportAt: 1000, batteryPct: 10 }));
    expect((await snapOf(t, id))!.batteryPct).toBe(80);
  });

  it("kioskAppInstalled reflects the policy's kiosk package in applicationReports", async () => {
    await connect(t);
    const id = await mkDevice(t, { serial: "K1" });
    const name = "enterprises/fake/devices/k";
    await ingest(t, dev({ name, serial: "K1", apps: [{ packageName: "com.android.chrome", versionName: "1" }] }));
    expect((await snapOf(t, id))!.kioskAppInstalled).toBe(false);
    await ingest(t, dev({ name, serial: "K1", apps: [{ packageName: "co.passportos.counter", versionName: "2.1.0" }] }));
    const s = (await snapOf(t, id))!;
    expect(s.kioskAppInstalled).toBe(true);
    expect(s.appVersions).toEqual({ "co.passportos.counter": "2.1.0" });
  });
});

describe("reconcile", () => {
  it("is a no-op when not connected", async () => {
    seedFakeDevice({ name: "enterprises/fake/devices/x", serial: "X" });
    expect(await t.action(internal.mdm.sync.reconcile, {})).toEqual({ skipped: true, seen: 0 });
    expect(await t.run((ctx) => ctx.db.query("mdmUnmatched").collect())).toHaveLength(0);
  });

  it("lists every device, ingests them and records lastReconcileAt", async () => {
    await connect(t);
    const id = await mkDevice(t, { serial: "R1" });
    seedFakeDevice({ name: "enterprises/fake/devices/r1", serial: "R1", lastStatusReportAt: Date.now() });
    seedFakeDevice({ name: "enterprises/fake/devices/r2", serial: "UNKNOWN" });
    const r = await t.action(internal.mdm.sync.reconcile, {});
    expect(r).toEqual({ skipped: false, seen: 2 });
    expect((await getDevice(t, id))!.mdmDeviceName).toBe("enterprises/fake/devices/r1");
    expect(await unmatched(t)).toHaveLength(1);
    const st = await t.query(internal.mdm.status.status, { actor: admin, args: {} });
    expect(st.lastReconcileAt).toBeTypeOf("number");
    expect(st.lastReconcileError).toBeUndefined();
  });

  it("records the error and keeps going next time when the provider fails", async () => {
    await connect(t);
    fakeState.failNext = "boom";
    await t.action(internal.mdm.sync.reconcile, {});
    expect((await t.query(internal.mdm.status.status, { actor: admin, args: {} })).lastReconcileError).toBe("boom");
    await t.action(internal.mdm.sync.reconcile, {});
    expect((await t.query(internal.mdm.status.status, { actor: admin, args: {} })).lastReconcileError).toBeUndefined();
  });
});

describe("unmatched.resolve", () => {
  it("binds the chosen asset and refuses an asset bound elsewhere", async () => {
    await connect(t);
    const name = "enterprises/fake/devices/u";
    seedFakeDevice({ name, serial: "MYSTERY" });
    await t.mutation(internal.mdm.sync.ingest, { provider: "fake", device: dev({ name, serial: "MYSTERY" }) });
    const [row] = await unmatched(t);
    const bound = await mkDevice(t, { mdmDeviceName: "enterprises/fake/devices/other" });
    await expect(t.mutation(internal.mdm.status.unmatchedResolve, { actor: admin, args: { id: row._id, deviceId: bound } })).rejects.toThrow(/already bound/);
    const id = await mkDevice(t, { serial: "LABEL" });
    await t.mutation(internal.mdm.status.unmatchedResolve, { actor: admin, args: { id: row._id, deviceId: id } });
    expect(await getDevice(t, id)).toMatchObject({ mdmDeviceName: name });
    expect(await t.query(internal.mdm.status.unmatchedList, { actor: admin, args: {} })).toEqual({ items: [] });
  });
});
