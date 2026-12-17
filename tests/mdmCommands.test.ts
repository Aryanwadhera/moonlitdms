import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { fakeState, seedFakeDevice } from "../convex/mdm/fake";
import { admin, connect, dump, getDevice, mkDevice, other, setup, type T } from "./mdmSetup";

let t: T;
const NAME = "enterprises/fake/devices/t1";

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
  t = setup();
  await connect(t);
});
afterEach(() => {
  vi.useRealTimers();
});

async function bound(o: Record<string, any> = {}) {
  const id = await mkDevice(t, { mdmDeviceName: NAME, mdmProvider: "fake", ...o });
  seedFakeDevice({ name: NAME, serial: "S" });
  return id;
}
const request = (deviceId: any, type: any, params?: any, actor = admin, phrase?: string) =>
  t.mutation(internal.mdm.commands.request, { actor, args: { deviceId, type, reason: "testing", params, phrase } });
const approve = (commandId: any, phrase: string, actor = other) =>
  t.mutation(internal.mdm.commands.approve, { actor, args: { commandId, phrase } });
const cmd = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
const tagOf = async (id: any) => (await getDevice(t, id))!.assetTag;
/** Requests a destructive command with the right typed phrase and approves it as a different admin. */
async function requestAndApprove(id: any, type: any, params?: any) {
  const tag = await tagOf(id);
  const r: any = await request(id, type, params, admin, `${type.toUpperCase()} ${tag}`);
  await approve(r.commandId, tag);
  return r.commandId;
}

describe("tiers on a provider device (fake)", () => {
  it("standard: the asset tag executes at once, no second person", async () => {
    const id = await bound();
    const tag = await tagOf(id);
    await expect(request(id, "reboot")).rejects.toThrow(/asset tag/);
    const r: any = await request(id, "reboot", undefined, admin, tag);
    expect(r.status).toBe("pending");
    expect(fakeState.commands).toHaveLength(0); // scheduled, not yet run
    await settle();
    const c = await cmd(r.commandId);
    expect(c.status).toBe("done");
    expect(c.tier).toBe("standard");
    expect(c.providerOperation).toMatch(/operations\/op0001/);
    expect(fakeState.commands).toMatchObject([{ deviceName: NAME, type: "reboot" }]);
    const actions = (await dump(t)).auditLog.map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["mdm.command.request", "mdm.command.result"]));
  });

  it("protective: needs the portal and the asset tag", async () => {
    const id = await bound();
    const tag = await tagOf(id);
    await expect(request(id, "lock", undefined, { ...admin, via: undefined }, tag)).rejects.toThrow(/portal/);
    await expect(request(id, "lock", undefined, admin, "nope")).rejects.toThrow(/asset tag/);
    const r: any = await request(id, "lock", undefined, admin, tag);
    await settle();
    expect((await cmd(r.commandId)).status).toBe("done");
    expect(fakeState.commands).toMatchObject([{ type: "lock" }]);
  });

  it("destructive: nothing is sent before approval, and approval triggers the provider", async () => {
    const id = await bound();
    const tag = await tagOf(id);
    await expect(request(id, "clear_app_data", { packageNames: ["a.b"] }, admin, tag)).rejects.toThrow(/CLEAR_APP_DATA/);
    const r: any = await request(id, "clear_app_data", { packageNames: ["a.b"] }, admin, `CLEAR_APP_DATA ${tag}`);
    expect(r).toMatchObject({ status: "awaiting_approval" });
    expect(Math.abs(r.approvalDeadline - Date.now() - 60 * 60 * 1000)).toBeLessThan(50);
    await settle();
    expect(fakeState.commands).toHaveLength(0);
    await approve(r.commandId, tag);
    await settle();
    expect((await cmd(r.commandId)).status).toBe("done");
    expect(fakeState.commands).toMatchObject([{ type: "clear_app_data" }]);
  });

  it("marks the command failed when the provider throws", async () => {
    const id = await bound();
    const r: any = await request(id, "reboot", undefined, admin, await tagOf(id));
    fakeState.failNext = "provider exploded";
    await settle();
    expect(await cmd(r.commandId)).toMatchObject({ status: "failed", error: "provider exploded" });
  });

  it("cancel stops a pending approval and a cancelled one cannot be approved", async () => {
    const id = await bound();
    const tag = await tagOf(id);
    const r: any = await request(id, "clear_app_data", { packageNames: ["a.b"] }, admin, `CLEAR_APP_DATA ${tag}`);
    await t.mutation(internal.mdm.commands.cancel, { actor: admin, args: { commandId: r.commandId } });
    await expect(approve(r.commandId, tag)).rejects.toThrow(/cancelled/);
    expect((await dump(t)).auditLog.map((a: any) => a.action)).toContain("mdm.command.cancel");
  });

  it("validates type, device, params, reason and provider support", async () => {
    const id = await bound();
    const tag = await tagOf(id);
    await expect(request(id, "policy_change", undefined, admin, tag)).rejects.toThrow(/agent.policy/);
    await expect(request(id, "ring")).rejects.toThrow(/not supported by the fake provider/);
    await expect(request(id, "clear_app_data", {}, admin, `CLEAR_APP_DATA ${tag}`)).rejects.toThrow(/packageNames/);
    await expect(request(id, "wipe", {}, admin, `WIPE ${tag}`)).rejects.toThrow(/afterStatus/);
    await expect(t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: id, type: "lock", reason: "  ", phrase: tag } })).rejects.toThrow(/reason/);
    const unenrolled = await mkDevice(t);
    await expect(request(unenrolled, "lock")).rejects.toThrow(/not enrolled/);
    const retired = await mkDevice(t, { mdmDeviceName: "x", mdmProvider: "fake", status: "retired", retiredAt: 1 });
    await expect(request(retired, "lock")).rejects.toThrow(/retired/);
  });

  it("MDM_UNAVAILABLE when the provider is not connected", async () => {
    const t2 = setup();
    const id = await mkDevice(t2, { mdmDeviceName: NAME, mdmProvider: "fake" });
    await expect(t2.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: id, type: "lock", reason: "x" } })).rejects.toThrow(/not connected/);
  });
});

describe("wipe", () => {
  const recent = () => Date.now() - 5 * 60 * 1000;
  async function withSnapshot(lastStatusReportAt: number, o: Record<string, any> = {}) {
    const id = await bound(o);
    await t.mutation(internal.mdm.sync.ingest, {
      provider: "fake",
      device: { name: NAME, serial: "S", apps: [], nonCompliance: [], lastStatusReportAt },
    });
    return id;
  }

  it("refuses a device that reported in the last 10 minutes", async () => {
    const id = await withSnapshot(recent(), { serial: "S" });
    await expect(request(id, "wipe", { afterStatus: "retired" }, admin, `WIPE ${await tagOf(id)}`)).rejects.toThrow(/last 10 minutes/);
  });

  it("allows it with storeClosedOrLost, on a lost device, or when the device has been quiet", async () => {
    const id = await withSnapshot(recent());
    const w = (id: any, p: any) => tagOf(id).then((tag) => request(id, "wipe", p, admin, `WIPE ${tag}`));
    expect((await w(id, { afterStatus: "in_stock", storeClosedOrLost: true })).status).toBe("awaiting_approval");
    const lost = await withSnapshot(recent(), { status: "lost", serial: "S2", mdmDeviceName: "enterprises/fake/devices/t2" });
    await w(lost, { afterStatus: "retired" });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    const quiet = await mkDevice(t, { serial: "S3", mdmDeviceName: "enterprises/fake/devices/t3", mdmProvider: "fake" });
    await w(quiet, { afterStatus: "retired" });
  });

  it("re-checks the guard at approval time", async () => {
    const id = await withSnapshot(Date.now() - 11 * 60 * 1000);
    const tag = await tagOf(id);
    const r: any = await request(id, "wipe", { afterStatus: "retired" }, admin, `WIPE ${tag}`);
    await t.mutation(internal.mdm.sync.ingest, { provider: "fake", device: { name: NAME, serial: "S", apps: [], nonCompliance: [], lastStatusReportAt: Date.now() } });
    await expect(approve(r.commandId, tag)).rejects.toThrow(/last 10 minutes/);
  });

  it("needs the WIPE phrase, then wipes after approval and sets the device status to afterStatus", async () => {
    const id = await withSnapshot(Date.now() - 60 * 60 * 1000);
    const tag = await tagOf(id);
    await expect(request(id, "wipe", { afterStatus: "retired" }, admin, tag)).rejects.toThrow(/WIPE ML-/);
    const r: any = await request(id, "wipe", { afterStatus: "retired" }, admin, `WIPE ${tag}`);
    await expect(approve(r.commandId, `WIPE ${tag}`)).rejects.toThrow(/asset tag/);
    await approve(r.commandId, tag);
    await settle();
    expect(fakeState.wipes).toHaveLength(1);
    expect(fakeState.devices.has(NAME)).toBe(false);
    const d = (await getDevice(t, id))!;
    expect(d.status).toBe("retired");
    expect(d.retiredAt).toBeTypeOf("number");
    expect(d.mdmDeviceName).toBeUndefined();
    expect((await cmd(r.commandId)).status).toBe("done");
  });

  it("afterStatus in_stock keeps the device active", async () => {
    const id = await withSnapshot(Date.now() - 60 * 60 * 1000);
    await requestAndApprove(id, "wipe", { afterStatus: "in_stock" });
    await settle();
    const d = (await getDevice(t, id))!;
    expect(d.status).toBe("in_stock");
    expect(d.retiredAt).toBeUndefined();
  });

  it("a failed wipe leaves the device status alone", async () => {
    const id = await withSnapshot(Date.now() - 60 * 60 * 1000);
    const tag = await tagOf(id);
    const r: any = await request(id, "wipe", { afterStatus: "retired" }, admin, `WIPE ${tag}`);
    fakeState.failNext = "nope";
    await approve(r.commandId, tag);
    await settle();
    expect((await getDevice(t, id))!.status).toBe("deployed");
    expect((await cmd(r.commandId)).status).toBe("failed");
  });
});

describe("wipe revert", () => {
  it("restores status and binding when a done wipe later fails via COMMAND", async () => {
    const id = await bound();
    await t.mutation(internal.mdm.sync.ingest, {
      provider: "fake",
      device: { name: NAME, serial: "S", apps: [], nonCompliance: [], lastStatusReportAt: Date.now() - 3600_000 },
    });
    const commandId = await requestAndApprove(id, "wipe", { afterStatus: "retired" });
    await settle();
    const wiped = (await getDevice(t, id))!;
    expect(wiped.status).toBe("retired");
    expect(wiped.mdmDeviceName).toBeUndefined();
    const c = await cmd(commandId);
    expect(c.params).toMatchObject({ prevStatus: "deployed", prevMdmDeviceName: NAME });
    // The wipe call may return no operation id; give it one so the COMMAND notification can match.
    await t.run((ctx) => ctx.db.patch(commandId, { providerOperation: "operations/wipe1" }));
    await t.mutation(internal.mdm.commands.onOperation, { operation: "operations/wipe1", done: true, error: "wipe failed" });
    const d = (await getDevice(t, id))!;
    expect(d).toMatchObject({ status: "deployed", mdmDeviceName: NAME });
    expect(d.retiredAt).toBeUndefined();
    expect((await cmd(commandId)).status).toBe("failed");
    expect((await dump(t)).auditLog.map((a: any) => a.action)).toContain("mdm.command.wipe.reverted");
  });
});

describe("COMMAND notifications", () => {
  it("an operation error flips a done command to failed", async () => {
    const id = await bound();
    const r: any = await request(id, "lock", undefined, admin, await tagOf(id));
    await settle();
    const op = (await cmd(r.commandId)).providerOperation;
    await t.mutation(internal.mdm.commands.onOperation, { operation: op, done: true, error: "device offline" });
    expect(await cmd(r.commandId)).toMatchObject({ status: "failed", error: "device offline" });
  });
});
