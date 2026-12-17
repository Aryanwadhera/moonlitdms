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
const request = (deviceId: any, type: any, params?: any, actor = admin) =>
  t.mutation(internal.mdm.commands.request, { actor, args: { deviceId, type, reason: "testing", params } });
const confirm = (commandId: any, phrase: string, actor = admin) =>
  t.mutation(internal.mdm.commands.confirm, { actor, args: { commandId, phrase } });
const cmd = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);

describe("two-step commands", () => {
  it("request -> confirm -> provider call -> done, all audited", async () => {
    const id = await bound();
    const tag = (await getDevice(t, id))!.assetTag;
    const r = await request(id, "reboot");
    expect(r.confirmPhrase).toBe(tag);
    expect(r.confirmDeadline - Date.now()).toBeGreaterThan(119_000);
    expect(r.confirmDeadline - Date.now()).toBeLessThanOrEqual(125_000);
    expect((await cmd(r.commandId)).status).toBe("awaiting_confirm");
    expect(fakeState.commands).toHaveLength(0); // nothing sent before confirm
    await confirm(r.commandId, tag);
    await settle();
    const c = await cmd(r.commandId);
    expect(c.status).toBe("done");
    expect(c.providerOperation).toMatch(/operations\/op0001/);
    expect(fakeState.commands).toMatchObject([{ deviceName: NAME, type: "reboot" }]);
    const actions = (await dump(t)).auditLog.map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["mdm.command.request", "mdm.command.confirm", "mdm.command.result"]));
  });

  it("refuses a confirm from a different sub", async () => {
    const id = await bound();
    const r = await request(id, "lock");
    const tag = (await getDevice(t, id))!.assetTag;
    await expect(confirm(r.commandId, tag, other)).rejects.toThrow(/Only the admin who requested/);
    expect((await cmd(r.commandId)).status).toBe("awaiting_confirm");
    expect(fakeState.commands).toHaveLength(0);
  });

  it("refuses a wrong phrase and lets the right one through afterwards", async () => {
    const id = await bound();
    const r = await request(id, "lock");
    const tag = (await getDevice(t, id))!.assetTag;
    await expect(confirm(r.commandId, tag.toLowerCase())).rejects.toThrow(/does not match/);
    await expect(confirm(r.commandId, "yes")).rejects.toThrow(/does not match/);
    await confirm(r.commandId, tag);
    await settle();
    expect((await cmd(r.commandId)).status).toBe("done");
  });

  it("refuses after the 2 minute window, and list shows it as expired", async () => {
    const id = await bound();
    const r = await request(id, "reboot");
    const tag = (await getDevice(t, id))!.assetTag;
    vi.setSystemTime(r.confirmDeadline + 1);
    await expect(confirm(r.commandId, tag)).rejects.toThrow(/expired/);
    const list = await t.query(internal.mdm.commands.list, { actor: admin, args: { deviceId: id } });
    expect(list.items[0].status).toBe("expired");
    expect(fakeState.commands).toHaveLength(0);
    expect(await t.mutation(internal.mdm.commands.expireStale, {})).toBe(1);
    expect((await cmd(r.commandId)).status).toBe("expired");
  });

  it("confirms exactly at the deadline", async () => {
    const id = await bound();
    const r = await request(id, "reboot");
    vi.setSystemTime(r.confirmDeadline);
    await confirm(r.commandId, (await getDevice(t, id))!.assetTag);
  });

  it("cancel stops a pending request and a cancelled one cannot be confirmed", async () => {
    const id = await bound();
    const r = await request(id, "reboot");
    await t.mutation(internal.mdm.commands.cancel, { actor: admin, args: { commandId: r.commandId } });
    await expect(confirm(r.commandId, (await getDevice(t, id))!.assetTag)).rejects.toThrow(/cancelled/);
    expect((await dump(t)).auditLog.map((a: any) => a.action)).toContain("mdm.command.cancel");
  });

  it("marks the command failed when the provider throws, without leaking more than the message", async () => {
    const id = await bound();
    const r = await request(id, "reboot");
    fakeState.failNext = "provider exploded";
    await confirm(r.commandId, (await getDevice(t, id))!.assetTag);
    await settle();
    expect(await cmd(r.commandId)).toMatchObject({ status: "failed", error: "provider exploded" });
  });

  it("validates type, device, params and reason", async () => {
    const id = await bound();
    await expect(request(id, "policy_change")).rejects.toThrow(/mdm.policies.update/);
    await expect(request(id, "clear_app_data", {})).rejects.toThrow(/packageNames/);
    await expect(request(id, "wipe", {})).rejects.toThrow(/afterStatus/);
    await expect(t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: id, type: "lock", reason: "  " } })).rejects.toThrow(/reason/);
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
    await expect(request(id, "wipe", { afterStatus: "retired" })).rejects.toThrow(/last 10 minutes/);
  });

  it("allows it with storeClosedOrLost, on a lost device, or when the device has been quiet", async () => {
    const id = await withSnapshot(recent());
    expect((await request(id, "wipe", { afterStatus: "in_stock", storeClosedOrLost: true })).confirmPhrase).toMatch(/^WIPE ML-/);
    const lost = await withSnapshot(recent(), { status: "lost", serial: "S2", mdmDeviceName: "enterprises/fake/devices/t2" });
    await request(lost, "wipe", { afterStatus: "retired" });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    const quiet = await mkDevice(t, { serial: "S3", mdmDeviceName: "enterprises/fake/devices/t3", mdmProvider: "fake" });
    await request(quiet, "wipe", { afterStatus: "retired" });
  });

  it("re-checks the guard at confirm time", async () => {
    const id = await withSnapshot(Date.now() - 11 * 60 * 1000);
    const r = await request(id, "wipe", { afterStatus: "retired" });
    await t.mutation(internal.mdm.sync.ingest, { provider: "fake", device: { name: NAME, serial: "S", apps: [], nonCompliance: [], lastStatusReportAt: Date.now() } });
    await expect(confirm(r.commandId, r.confirmPhrase)).rejects.toThrow(/last 10 minutes/);
  });

  it("needs the WIPE phrase, then wipes and sets the device status to afterStatus", async () => {
    const id = await withSnapshot(Date.now() - 60 * 60 * 1000);
    const tag = (await getDevice(t, id))!.assetTag;
    const r = await request(id, "wipe", { afterStatus: "retired" });
    expect(r.confirmPhrase).toBe(`WIPE ${tag}`);
    await expect(confirm(r.commandId, tag)).rejects.toThrow(/does not match/);
    await confirm(r.commandId, r.confirmPhrase);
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
    const r = await request(id, "wipe", { afterStatus: "in_stock" });
    await confirm(r.commandId, r.confirmPhrase);
    await settle();
    const d = (await getDevice(t, id))!;
    expect(d.status).toBe("in_stock");
    expect(d.retiredAt).toBeUndefined();
  });

  it("a failed wipe leaves the device status alone", async () => {
    const id = await withSnapshot(Date.now() - 60 * 60 * 1000);
    const r = await request(id, "wipe", { afterStatus: "retired" });
    fakeState.failNext = "nope";
    await confirm(r.commandId, r.confirmPhrase);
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
    const r = await request(id, "wipe", { afterStatus: "retired" });
    await confirm(r.commandId, r.confirmPhrase);
    await settle();
    const wiped = (await getDevice(t, id))!;
    expect(wiped.status).toBe("retired");
    expect(wiped.mdmDeviceName).toBeUndefined();
    const c = await cmd(r.commandId);
    expect(c.params).toMatchObject({ prevStatus: "deployed", prevMdmDeviceName: NAME });
    // The wipe call may return no operation id; give it one so the COMMAND notification can match.
    await t.run((ctx) => ctx.db.patch(r.commandId, { providerOperation: "operations/wipe1" }));
    await t.mutation(internal.mdm.commands.onOperation, { operation: "operations/wipe1", done: true, error: "wipe failed" });
    const d = (await getDevice(t, id))!;
    expect(d).toMatchObject({ status: "deployed", mdmDeviceName: NAME });
    expect(d.retiredAt).toBeUndefined();
    expect((await cmd(r.commandId)).status).toBe("failed");
    expect((await dump(t)).auditLog.map((a: any) => a.action)).toContain("mdm.command.wipe.reverted");
  });
});

describe("COMMAND notifications", () => {
  it("an operation error flips a done command to failed", async () => {
    const id = await bound();
    const r = await request(id, "lock");
    await confirm(r.commandId, (await getDevice(t, id))!.assetTag);
    await settle();
    const op = (await cmd(r.commandId)).providerOperation;
    await t.mutation(internal.mdm.commands.onOperation, { operation: op, done: true, error: "device offline" });
    expect(await cmd(r.commandId)).toMatchObject({ status: "failed", error: "device offline" });
  });
});
