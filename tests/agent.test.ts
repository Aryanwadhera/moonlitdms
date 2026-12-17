import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { agentCall, enrolledAgent, mkEnrollment, newDeviceKey, register } from "./agentHelpers";
import { admin, dump, getDevice, mkAgentDevice, mkDevice, other, setup, type T } from "./mdmSetup";

let t: T;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
  t = setup();
});
afterEach(() => vi.useRealTimers());

const row = <T2 = any>(fn: (ctx: any) => Promise<T2>) => t.run(fn);
const hb = (a: { key: any; agentDeviceId: string }, telemetry: any = {}, o: any = {}) => agentCall(t, "POST", "/agent/v1/heartbeat", a.key, a.agentDeviceId, { telemetry }, o);
const snapshot = async (deviceId: any) => (await row((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q: any) => q.eq("deviceId", deviceId)).first())) as any;
const issue = (deviceId: any, type: string, o: { params?: any; phrase?: string; actor?: any } = {}) =>
  t.mutation(internal.mdm.commands.request, { actor: o.actor ?? admin, args: { deviceId, type: type as any, reason: "testing", params: o.params, phrase: o.phrase } }) as Promise<any>;

describe("register", () => {
  it("binds to the asset the token was created for, and uses the token once", async () => {
    const deviceId = await mkDevice(t, { serial: "SN-A1" });
    const key = await newDeviceKey();
    const token = await mkEnrollment(t, { deviceId });
    const r = await register(t, token, key, { serial: "SN-A1", model: "Tab A9", imei: "356938035643809" });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ deviceId, heartbeatSeconds: 60, pollSeconds: 15 });
    expect(r.json.serverTime).toBeTypeOf("number");
    expect(r.json.agentDeviceId).toBeTypeOf("string");
    expect(r.json.assetTag).toMatch(/^ML-/);
    const d = (await getDevice(t, deviceId))!;
    expect(d).toMatchObject({ mdmProvider: "agent", mdmDeviceName: r.json.agentDeviceId, mdmPolicyKey: "passport-kiosk-agent-v1", imei: "356938035643809" });
    const ad = await row((ctx) => ctx.db.get(r.json.agentDeviceId));
    expect(ad).toMatchObject({ deviceId, thumbprint: expect.any(String), agentVersion: "1.0.0 (1)" });
    expect(ad.publicKeyJwk).toEqual(key.jwk);
    expect((await snapshot(deviceId)).provider).toBe("agent");
    // reused token
    const again = await register(t, token, await newDeviceKey(), { serial: "SN-A1" });
    expect(again.status).toBe(401);
    expect(again.json.error.code).toBe("UNAUTHENTICATED");
    expect(again.json.serverTime).toBeTypeOf("number");
  });

  it("refuses expired, unknown, revoked tokens and private keys", async () => {
    const key = await newDeviceKey();
    expect((await register(t, await mkEnrollment(t, { expiresAt: Date.now() - 1000 }), key, { serial: "X1" })).status).toBe(401);
    expect((await register(t, "nope", key, { serial: "X1" })).status).toBe(401);
    const revoked = await mkEnrollment(t);
    await row(async (ctx) => {
      for (const x of await ctx.db.query("agentEnrollments").collect()) await ctx.db.patch(x._id, { revokedAt: Date.now() });
    });
    expect((await register(t, revoked, key, { serial: "X1" })).status).toBe(401);
    const ok = await mkEnrollment(t);
    const res = await t.fetch("/agent/v1/register", {
      method: "POST",
      body: JSON.stringify({ enrollToken: ok, publicKeyJwk: { ...key.jwk, d: "AAAA" }, hardware: { serial: "X1" } }),
    });
    expect(res.status).toBe(400);
    expect((await register(t, ok, key, { serial: "X1" })).status).toBe(200); // the failed attempt did not burn the token
  });

  it("without an asset: matches by serial, or autocreates a deployed device", async () => {
    const existing = await mkDevice(t, { serial: "SN-777 8" });
    const m = await register(t, await mkEnrollment(t), await newDeviceKey(), { serial: "sn-7778" });
    expect(m.status).toBe(200);
    expect(m.json.deviceId).toBe(existing);

    const r = await register(t, await mkEnrollment(t, { purpose: "demo" }), await newDeviceKey(), { serial: "NEWSERIAL1234", model: "Tab A9", manufacturer: "Samsung", wifiMac: "aa:bb:cc:dd:ee:ff" });
    expect(r.status).toBe(200);
    const d = (await getDevice(t, r.json.deviceId))!;
    expect(d).toMatchObject({ status: "deployed", purpose: "demo", name: "Tab A9 1234", type: "tablet", serial: "NEWSERIAL1234", mdmProvider: "agent", make: "Samsung" });
    expect(d.assetTag).toBe(r.json.assetTag);
    const acts = (await dump(t)).auditLog.map((a: any) => a.action);
    expect(acts).toEqual(expect.arrayContaining(["agent.autocreate", "agent.register"]));

    const noSerial = await register(t, await mkEnrollment(t), await newDeviceKey(), { model: "x" });
    expect(noSerial.status).toBe(400);
  });

  it("autocreate defaults the purpose to passport_kiosk", async () => {
    const r = await register(t, await mkEnrollment(t), await newDeviceKey(), { serial: "AAAA9999" });
    expect((await getDevice(t, r.json.deviceId))!.purpose).toBe("passport_kiosk");
  });

  it("a serial that belongs to another asset is a CONFLICT and lands in the unmatched queue; the token survives", async () => {
    const a = await mkDevice(t, { serial: "SN-OWN-A" });
    const b = await mkDevice(t, { serial: "SN-OWN-B" });
    const token = await mkEnrollment(t, { deviceId: a });
    const r = await register(t, token, await newDeviceKey(), { serial: "SN-OWN-B" });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe("CONFLICT");
    const um = (await dump(t)).mdmUnmatched as any[];
    expect(um).toHaveLength(1);
    expect(um[0]).toMatchObject({ provider: "agent", serial: "SN-OWN-B" });
    expect((await getDevice(t, a))!.mdmProvider).toBeUndefined();
    expect((await getDevice(t, b))!.mdmProvider).toBeUndefined();
    // unmatched agent rows can only be dismissed
    await expect(t.mutation(internal.mdm.status.unmatchedResolve, { actor: admin, args: { id: um[0]._id, deviceId: a } })).rejects.toThrow(/enroll again/);
    await t.mutation(internal.mdm.status.unmatchedResolve, { actor: admin, args: { id: um[0]._id, deviceId: "ignore" } });
    // the same token still works for the right hardware
    expect((await register(t, token, await newDeviceKey(), { serial: "SN-OWN-A" })).status).toBe(200);
  });

  it("a different, unowned hardware serial is recorded as identityMismatch and never overwrites", async () => {
    const a = await mkDevice(t, { serial: "SN-REAL" });
    const r = await register(t, await mkEnrollment(t, { deviceId: a }), await newDeviceKey(), { serial: "SN-OTHER", imei: "490154203237518" });
    expect(r.status).toBe(200);
    expect((await getDevice(t, a))!.serial).toBe("SN-REAL");
    expect((await snapshot(a)).identityMismatch).toEqual(["serial"]);
    expect((await getDevice(t, a))!.imei).toBe("490154203237518"); // an empty imei is filled
  });

  it("refuses an asset another provider already manages, and a retired asset", async () => {
    const managed = await mkDevice(t, { serial: "SN-AM", mdmProvider: "amapi", mdmDeviceName: "enterprises/x/devices/1" });
    expect((await register(t, await mkEnrollment(t, { deviceId: managed }), await newDeviceKey(), { serial: "SN-AM" })).status).toBe(409);
    const retired = await mkDevice(t, { serial: "SN-RET", status: "retired", retiredAt: 1 });
    expect((await register(t, await mkEnrollment(t, { deviceId: retired }), await newDeviceKey(), { serial: "SN-RET" })).status).toBe(409);
  });

  it("re-enrolling a device revokes its previous key", async () => {
    const first = await enrolledAgent(t, { serial: "SN-RE" });
    const second = await register(t, await mkEnrollment(t, { deviceId: first.deviceId }), await newDeviceKey(), { serial: "SN-RE" });
    expect(second.status).toBe(200);
    expect((await hb(first)).status).toBe(401);
  });
});

describe("device JWT", () => {
  it("accepts a signed request and returns serverTime", async () => {
    const a = await enrolledAgent(t);
    const r = await hb(a, { battery: { pct: 80 } });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ policyVersion: 1, commands: [] });
    expect(Math.abs(r.json.serverTime - Date.now())).toBeLessThan(1000);
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects a bad signature, a wrong audience and a missing header", async () => {
    const a = await enrolledAgent(t);
    const evil = await newDeviceKey();
    expect((await hb(a, {}, { signWith: evil.priv })).status).toBe(401);
    expect((await hb(a, {}, { aud: "moonlitdms" })).status).toBe(401);
    expect((await hb(a, {}, { noAuth: true })).status).toBe(401);
    expect((await agentCall(t, "GET", "/agent/v1/commands", a.key, "bogus-id")).status).toBe(401);
  });

  it("rejects a replayed jti", async () => {
    const a = await enrolledAgent(t);
    expect((await hb(a, {}, { jti: "fixed-jti-1" })).status).toBe(200);
    expect((await hb(a, {}, { jti: "fixed-jti-1" })).status).toBe(401);
  });

  it("rejects a tampered body (bh) and a token valid for longer than 60 seconds", async () => {
    const a = await enrolledAgent(t);
    expect((await hb(a, { battery: { pct: 1 } }, { bodyOverride: JSON.stringify({ telemetry: { battery: { pct: 99 } } }) })).status).toBe(401);
    expect((await hb(a, {}, { ttl: 61 })).status).toBe(401);
  });

  it("allows 120 seconds of clock skew, not more", async () => {
    const a = await enrolledAgent(t);
    const now = Math.floor(Date.now() / 1000);
    expect((await hb(a, {}, { iat: now - 100 })).status).toBe(200); // a device that is 100 s behind: exp is 40 s in the past
    expect((await hb(a, {}, { iat: now + 100 })).status).toBe(200); // 100 s ahead
    expect((await hb(a, {}, { iat: now - 400 })).status).toBe(401);
    expect((await hb(a, {}, { iat: now + 400 })).status).toBe(401);
  });

  it("a revoked agent gets 401 on every endpoint", async () => {
    const a = await enrolledAgent(t);
    await row((ctx) => ctx.db.patch(a.agentDeviceId as any, { revokedAt: Date.now() }));
    expect((await hb(a)).status).toBe(401);
    expect((await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId)).status).toBe(401);
    expect((await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId)).status).toBe(401);
  });

  it("a retired asset cannot talk either", async () => {
    const a = await enrolledAgent(t);
    await row((ctx) => ctx.db.patch(a.deviceId, { status: "retired", retiredAt: Date.now() }));
    expect((await hb(a)).status).toBe(401);
  });
});

describe("heartbeat telemetry", () => {
  it("fills the snapshot with provider agent and the agent fields", async () => {
    const a = await enrolledAgent(t, { serial: "SN-HB" });
    const at = Date.now() - 5000;
    const r = await hb(a, {
      battery: { pct: 64, charging: true, plugged: "ac", health: "good", tempC: 31.5 },
      storage: { freeBytes: 1000, totalBytes: 5000 },
      memory: { availBytes: 200, totalBytes: 900 },
      os: { androidVersion: "14", sdk: 34, securityPatch: "2026-11-01", buildId: "UP1A" },
      uptimeMs: 12345,
      bootAt: at - 12345,
      network: { type: "wifi", ssid: "Store", rssi: -50, ip: "10.0.0.2" },
      kiosk: { package: "co.passportos.counter", inLockTask: true, foreground: true, lastForegroundAt: at },
      apps: [{ package: "co.passportos.counter", versionName: "2.1", versionCode: 21 }],
      screenOn: true,
      agentVersion: "1.0.1 (2)",
      policyVersionApplied: 1,
      errors: [{ code: "wifi_flap", at }],
      surprise: "dropped",
    });
    expect(r.status).toBe(200);
    const s = await snapshot(a.deviceId);
    expect(s).toMatchObject({
      provider: "agent",
      providerDeviceName: a.agentDeviceId,
      batteryPct: 64,
      batteryCharging: true,
      batteryPlugged: "ac",
      batteryHealth: "good",
      batteryTempC: 31.5,
      storageFreeBytes: 1000,
      storageTotalBytes: 5000,
      memoryAvailBytes: 200,
      memoryTotalBytes: 900,
      osVersion: "14",
      androidSdk: 34,
      securityPatch: "2026-11-01",
      buildId: "UP1A",
      uptimeMs: 12345,
      network: { type: "wifi", ssid: "Store", rssi: -50, ip: "10.0.0.2" },
      kioskPackage: "co.passportos.counter",
      kioskInLockTask: true,
      kioskForeground: true,
      kioskLastForegroundAt: at,
      kioskAppInstalled: true,
      appVersions: { "co.passportos.counter": "2.1" },
      screenOn: true,
      agentVersion: "1.0.1 (2)",
      policyVersionApplied: 1,
      policyCompliant: true,
      errors: [{ code: "wifi_flap", at }],
    });
    expect(Math.abs(s.lastStatusReportAt - Date.now())).toBeLessThan(50);
    expect(s.surprise).toBeUndefined();
    expect((await row((ctx) => ctx.db.get(a.agentDeviceId as any))).agentVersion).toBe("1.0.1 (2)");
    // "Kiosk app running" is a real signal now.
    const snap = await t.query(internal.mdm.status.snapshotGet, { actor: admin, args: { deviceId: a.deviceId } });
    expect(snap!.kioskRunning).toBe(true);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    expect((await t.query(internal.mdm.status.snapshotGet, { actor: admin, args: { deviceId: a.deviceId } }))!.kioskRunning).toBe(false);
    // devices.get exposes the same snapshot
    const detail = await t.query(internal.devices.get, { actor: admin, args: { deviceId: a.deviceId } });
    expect(detail.mdm).toMatchObject({ provider: "agent", batteryPct: 64 });
  });

  it("stores location only when sent, and keeps the last one", async () => {
    const a = await enrolledAgent(t);
    await hb(a, { battery: { pct: 50 } });
    expect((await snapshot(a.deviceId)).location).toBeUndefined();
    await hb(a, { location: { lat: 51.5, lng: -0.12, accuracyM: 20, at: Date.now() - 1000 } });
    expect((await snapshot(a.deviceId)).location).toMatchObject({ lat: 51.5, lng: -0.12, accuracyM: 20 });
    await hb(a, { battery: { pct: 49 } });
    expect((await snapshot(a.deviceId)).location).toMatchObject({ lat: 51.5 });
    await hb(a, { location: { lat: 999, lng: 0 } }); // out of range: ignored
    expect((await snapshot(a.deviceId)).location.lat).toBe(51.5);
  });

  it("flags a policy version the device has not applied", async () => {
    const a = await enrolledAgent(t);
    await hb(a, { policyVersionApplied: 0 });
    expect(await snapshot(a.deviceId)).toMatchObject({ policyCompliant: false, nonCompliance: ["policy_version"] });
  });

  it("matches SIM ICCIDs against deviceConnections by hash, flags mismatches, and never stores the number", async () => {
    const a = await enrolledAgent(t);
    const other2 = await mkDevice(t);
    const mine = "8944500102198304826";
    const theirs = "8944500102198300000";
    const create = (deviceId: any, iccid: string) =>
      t.mutation(internal.connections.create, { actor: admin, args: { deviceId, kind: "data_plan", provider: "Giffgaff", iccid } as any });
    await create(a.deviceId, mine);
    await create(other2, theirs);

    await hb(a, { sims: [{ slot: 0, iccid: mine, carrier: "Giff" }, { slot: 1 }] });
    let s = await snapshot(a.deviceId);
    expect(s.sims).toEqual([
      { slot: 0, carrier: "Giff", iccidLast4: "4826", match: "matched" },
      { slot: 1, match: "unknown" },
    ]);
    expect(s.identityMismatch).not.toContain("simIccid");

    await hb(a, { sims: [{ slot: 0, iccid: theirs }] });
    s = await snapshot(a.deviceId);
    expect(s.sims[0]).toMatchObject({ match: "other_device", iccidLast4: "0000" });
    expect(s.identityMismatch).toContain("simIccid");

    await hb(a, { sims: [{ slot: 0, iccid: "8944500102198311111" }] });
    s = await snapshot(a.deviceId);
    expect(s.sims[0].match).toBe("unregistered");
    expect(s.identityMismatch).toContain("simIccid"); // the device has a registered plan, this card is not it

    await hb(a, { sims: [{ slot: 0, iccid: mine }] });
    expect((await snapshot(a.deviceId)).identityMismatch).not.toContain("simIccid");

    // no full ICCID anywhere in the snapshot or the audit log
    const everything = JSON.stringify([await snapshot(a.deviceId), (await dump(t)).auditLog]);
    for (const n of [mine, theirs, "8944500102198311111"]) expect(everything).not.toContain(n);
  });
});

describe("commands and ack", () => {
  it("delivers approved and pending commands only, on heartbeat and GET /commands", async () => {
    const d = await mkAgentDevice(t);
    const a = { ...(await enrolledAgent(t)) };
    const dev = a.deviceId;
    const tag = a.assetTag;
    const ring = await issue(dev, "ring", { params: { seconds: 5 } });
    const reboot = await issue(dev, "reboot", { phrase: tag });
    const wipe = await issue(dev, "wipe", { params: { afterStatus: "retired", storeClosedOrLost: true }, phrase: `WIPE ${tag}` });
    void d;
    let r = await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
    expect(r.status).toBe(200);
    expect(r.json.commands.map((c: any) => c.type)).toEqual(["ring", "reboot"]); // wipe still awaits approval
    expect(r.json.commands[0]).toMatchObject({ id: ring.commandId, type: "ring", params: { seconds: 5 } });
    expect(r.json.commands[0].issuedAt).toBeTypeOf("number");
    expect(r.json.commands[0].expiresAt).toBeGreaterThan(Date.now());
    await t.mutation(internal.mdm.commands.approve, { actor: other, args: { commandId: wipe.commandId, phrase: tag } });
    const h = await hb(a);
    expect(h.json.commands.map((c: any) => c.type)).toEqual(["ring", "reboot", "wipe"]);
    expect(reboot.status).toBe("pending");
  });

  it("ack is idempotent and moves forward only", async () => {
    const a = await enrolledAgent(t);
    const c = await issue(a.deviceId, "reboot", { phrase: a.assetTag });
    const ack = (status: string, extra: any = {}) => agentCall(t, "POST", "/agent/v1/commands/ack", a.key, a.agentDeviceId, { id: c.commandId, status, ...extra });
    expect((await ack("received")).json).toMatchObject({ id: c.commandId, status: "received" });
    expect((await ack("received")).json.status).toBe("received");
    expect((await ack("running")).json.status).toBe("running");
    expect((await ack("received")).json.status).toBe("running"); // stale ack ignored
    const done = await ack("done", { result: { ok: 1 } });
    expect(done.json.status).toBe("done");
    expect((await ack("done")).json.status).toBe("done");
    expect((await ack("failed", { error: "late" })).json.status).toBe("done");
    const row1 = await row((ctx) => ctx.db.get(c.commandId));
    expect(row1).toMatchObject({ status: "done", result: { ok: 1 } });
    const results = (await dump(t)).auditLog.filter((x: any) => x.action === "mdm.command.result" && x.targetId === c.commandId);
    expect(results).toHaveLength(1); // finished once
    const del = await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
    expect(del.json.commands).toEqual([]);
  });

  it("failed acks keep the error; bad input is a validation error; another device's command is 404", async () => {
    const a = await enrolledAgent(t);
    const b = await enrolledAgent(t);
    const c = await issue(a.deviceId, "reboot", { phrase: a.assetTag });
    const post = (who: any, body: any) => agentCall(t, "POST", "/agent/v1/commands/ack", who.key, who.agentDeviceId, body);
    expect((await post(b, { id: c.commandId, status: "done" })).status).toBe(404);
    expect((await post(a, { id: c.commandId, status: "bogus" })).status).toBe(400);
    expect((await post(a, { id: "garbage", status: "done" })).status).toBe(404);
    expect((await post(a, { id: c.commandId, status: "failed", error: "boom" })).json.status).toBe("failed");
    expect(await row((ctx) => ctx.db.get(c.commandId))).toMatchObject({ status: "failed", error: "boom" });
  });

  it("a command awaiting approval cannot be acked", async () => {
    const a = await enrolledAgent(t);
    const w = await issue(a.deviceId, "wipe", { params: { afterStatus: "retired", storeClosedOrLost: true }, phrase: `WIPE ${a.assetTag}` });
    const r = await agentCall(t, "POST", "/agent/v1/commands/ack", a.key, a.agentDeviceId, { id: w.commandId, status: "done" });
    expect(r.status).toBe(409);
  });

  it("locate result is stored as the device location", async () => {
    const a = await enrolledAgent(t);
    await hb(a);
    const c = await issue(a.deviceId, "locate");
    await agentCall(t, "POST", "/agent/v1/commands/ack", a.key, a.agentDeviceId, { id: c.commandId, status: "done", result: { lat: 40.7, lng: -74, accuracyM: 12 } });
    expect((await snapshot(a.deviceId)).location).toMatchObject({ lat: 40.7, lng: -74, accuracyM: 12 });
  });

  it("release: done unenrolls the device and ends the agent key", async () => {
    const a = await enrolledAgent(t);
    const rel = await issue(a.deviceId, "release", { phrase: `RELEASE ${a.assetTag}` });
    await t.mutation(internal.mdm.commands.approve, { actor: other, args: { commandId: rel.commandId, phrase: a.assetTag } });
    const r = await agentCall(t, "POST", "/agent/v1/commands/ack", a.key, a.agentDeviceId, { id: rel.commandId, status: "done" });
    expect(r.json.status).toBe("done");
    const d = (await getDevice(t, a.deviceId))!;
    expect([d.mdmProvider, d.mdmDeviceName]).toEqual([undefined, undefined]);
    expect((await hb(a)).status).toBe(401);
  });

  it("wipe: running is acked first; the server finishes it when the agent goes silent", async () => {
    const a = await enrolledAgent(t);
    const w = await issue(a.deviceId, "wipe", { params: { afterStatus: "retired", storeClosedOrLost: true }, phrase: `WIPE ${a.assetTag}` });
    await t.mutation(internal.mdm.commands.approve, { actor: other, args: { commandId: w.commandId, phrase: a.assetTag } });
    await agentCall(t, "POST", "/agent/v1/commands/ack", a.key, a.agentDeviceId, { id: w.commandId, status: "running" });
    expect(await t.mutation(internal.agent.core.settleWipes, {})).toBe(0); // still talking
    vi.setSystemTime(Date.now() + 6 * 60_000);
    expect(await t.mutation(internal.agent.core.settleWipes, {})).toBe(1);
    expect(await row((ctx) => ctx.db.get(w.commandId))).toMatchObject({ status: "done" });
    const d = (await getDevice(t, a.deviceId))!;
    expect(d.status).toBe("retired");
    expect(d.mdmDeviceName).toBeUndefined();
    expect((await row((ctx) => ctx.db.get(a.agentDeviceId as any))).revokedAt).toBeTypeOf("number");
  });

  it("wipe still obeys the guard for a device that is reporting", async () => {
    const a = await enrolledAgent(t);
    await hb(a);
    await expect(issue(a.deviceId, "wipe", { params: { afterStatus: "retired" }, phrase: `WIPE ${a.assetTag}` })).rejects.toThrow(/last 10 minutes/);
  });
});

describe("policy", () => {
  it("serves the seeded policy and its version", async () => {
    const a = await enrolledAgent(t);
    const r = await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId);
    expect(r.status).toBe(200);
    expect(r.json.version).toBe(1);
    expect(r.json.policy).toMatchObject({
      kiosk: { mode: "single_app", package: "co.passportos.counter", fallbackUrl: "https://app.passportos.co/device" },
      keyguardDisabled: true,
      statusBarDisabled: true,
      stayOnWhilePluggedIn: true,
      systemUpdate: { type: "windowed", startMinutes: 120, endMinutes: 300 },
      reportLocation: false,
      heartbeatSeconds: 60,
      pollSeconds: 15,
    });
    expect(r.json.policy.restrictions).toEqual([
      "no_factory_reset",
      "no_safe_boot",
      "no_usb_file_transfer",
      "no_add_user",
      "no_debugging",
      "no_install_unknown_sources",
      "no_config_date_time",
    ]);
  });
});
