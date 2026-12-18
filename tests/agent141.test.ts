import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { agentCall, enrolledAgent } from "./agentHelpers";
import { admin, setup, type T } from "./mdmSetup";

let t: T;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
  t = setup();
});
afterEach(() => vi.useRealTimers());

const hb = (a: any, telemetry: any = {}) => agentCall(t, "POST", "/agent/v1/heartbeat", a.key, a.agentDeviceId, { telemetry });
const snap = async (deviceId: any) => (await t.run((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q) => q.eq("deviceId", deviceId)).first())) as any;

describe("network state and weak signal telemetry", () => {
  it("stores state and weak on the snapshot", async () => {
    const a = await enrolledAgent(t, { serial: "SN-NET1" });
    expect((await hb(a, { network: { type: "wifi", ssid: "Store", state: "captive", weak: true } })).status).toBe(200);
    expect((await snap(a.deviceId)).network).toEqual({ type: "wifi", ssid: "Store", state: "captive", weak: true });
  });

  it("is tolerant: an unknown state or a non-boolean weak is dropped, the rest is kept", async () => {
    const a = await enrolledAgent(t, { serial: "SN-NET2" });
    expect((await hb(a, { network: { type: "wifi", state: "sideways", weak: "yes" } })).status).toBe(200);
    expect((await snap(a.deviceId)).network).toEqual({ type: "wifi" });
  });

  it("older agents without the fields still work", async () => {
    const a = await enrolledAgent(t, { serial: "SN-NET3" });
    await hb(a, { network: { type: "cellular", carrier: "X" } });
    const n = (await snap(a.deviceId)).network;
    expect(n.state).toBeUndefined();
    expect(n.weak).toBeUndefined();
  });

  it("devices.get and mdm.snapshot.get return them (the whole snapshot network)", async () => {
    const a = await enrolledAgent(t, { serial: "SN-NET4" });
    await hb(a, { network: { type: "wifi", state: "no_internet", weak: false } });
    const g: any = await t.query(internal.devices.get, { actor: admin, args: { deviceId: a.deviceId } });
    expect(g.mdm.network).toMatchObject({ state: "no_internet", weak: false });
    const s: any = await t.query(internal.mdm.status.snapshotGet, { actor: admin, args: { deviceId: a.deviceId } });
    expect(s.network).toMatchObject({ state: "no_internet", weak: false });
  });
});

describe("policy carries the device identity for the kiosk managed config", () => {
  it("returns device { id, assetTag, serial }", async () => {
    const a = await enrolledAgent(t, { serial: "SN-ID1" });
    const p = (await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId)).json as any;
    expect(p.device.id).toBe(a.deviceId);
    expect(typeof p.device.assetTag).toBe("string");
    expect(p.device.serial).toBe("SN-ID1");
  });
});
