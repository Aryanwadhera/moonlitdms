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

const hb = (a: { key: any; agentDeviceId: string }, telemetry: any = {}) => agentCall(t, "POST", "/agent/v1/heartbeat", a.key, a.agentDeviceId, { telemetry });
const issue = (deviceId: any, type: string, o: { params?: any; phrase?: string } = {}) =>
  t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId, type: type as any, reason: "testing", params: o.params, phrase: o.phrase } }) as Promise<any>;

/** Inserts a catalog app with versions directly (the upload flow is covered in agentCatalog.test.ts). */
async function mkApp(pkg: string, versions: { vc: number; name: string; channel: "stable" | "test"; status?: "active" | "pending_approval" }[]) {
  return t.run(async (ctx) => {
    const storageId = await ctx.storage.store(new Blob(["x"]));
    const appId = await ctx.db.insert("agentApps", { packageName: pkg, isAgent: false, signingCertSha256: "aa".repeat(32), createdAt: Date.now(), createdBySub: "sub_admin1" });
    for (const v of versions) {
      await ctx.db.insert("agentAppVersions", {
        appId,
        packageName: pkg,
        versionCode: v.vc,
        versionName: v.name,
        sha256: "bb".repeat(32),
        signingCertSha256: "aa".repeat(32),
        storageId,
        size: 1,
        channel: v.channel,
        isAgent: false,
        status: v.status ?? "active",
        uploadedBySub: "sub_admin1",
        createdAt: Date.now(),
      });
    }
    return appId as string;
  });
}

describe("C1 command label and requestedByName", () => {
  it("carries label and requester name on heartbeat and GET /commands", async () => {
    const a = await enrolledAgent(t);
    await issue(a.deviceId, "ring", { params: { seconds: 5 } });
    await issue(a.deviceId, "reboot", { phrase: a.assetTag });
    const r = await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
    expect(r.json.commands[0]).toMatchObject({ type: "ring", label: "Ring", requestedByName: admin.name });
    expect(r.json.commands[1]).toMatchObject({ type: "reboot", label: "Restart", requestedByName: admin.name });
    const h = await hb(a);
    expect(h.json.commands.map((c: any) => c.label)).toEqual(["Ring", "Restart"]);
  });

  it("omits requestedByName when the command has none", async () => {
    const a = await enrolledAgent(t);
    const c = await issue(a.deviceId, "ring");
    await t.run((ctx) => ctx.db.patch(c.commandId, { requestedByName: undefined }));
    const r = await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
    expect("requestedByName" in r.json.commands[0]).toBe(false);
  });

  it("labels installs with the catalog package and version name", async () => {
    const a = await enrolledAgent(t);
    const appId = await mkApp("co.passportos.counter", [
      { vc: 12, name: "1.2", channel: "stable" },
      { vc: 11, name: "1.1", channel: "test" },
    ]);
    await issue(a.deviceId, "install_app", { params: { appId }, phrase: a.assetTag });
    await issue(a.deviceId, "update_app", { params: { appId, versionCode: 11 }, phrase: a.assetTag });
    const r = await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
    expect(r.json.commands.map((c: any) => c.label)).toEqual(["Install Passport OS 1.2", "Update Passport OS 1.1"]);
  });
});

describe("C2 support_session", () => {
  it("is protective, validates minutes, needs the portal, and is delivered with its params", async () => {
    const a = await enrolledAgent(t);
    for (const minutes of [4, 241, 5.5, "10", undefined]) {
      await expect(issue(a.deviceId, "support_session", { params: { minutes }, phrase: a.assetTag })).rejects.toThrow(/minutes/);
    }
    await expect(issue(a.deviceId, "support_session", { params: { minutes: 10 }, phrase: "WRONG" })).rejects.toThrow();
    const c = await issue(a.deviceId, "support_session", { params: { minutes: 10, junk: 1 }, phrase: a.assetTag });
    const row: any = await t.run((ctx) => ctx.db.get(c.commandId));
    expect(row).toMatchObject({ type: "support_session", tier: "protective", params: { minutes: 10 } });
    const r = await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
    expect(r.json.commands[0]).toMatchObject({ type: "support_session", label: "Open support mode", params: { minutes: 10 } });
  });

  it("is agent provider only", async () => {
    const id = await t.run(async (ctx) => {
      const d = await ctx.db.insert("devices", {
        assetTag: "ML-9001", name: "Fake", type: "tablet", serial: "FAKE1", serialNorm: "FAKE1", status: "deployed", purpose: "passport_kiosk",
        createdAt: Date.now(), createdBySub: "s", updatedAt: Date.now(), mdmProvider: "fake", mdmDeviceName: "fake-1",
      } as any);
      return d;
    });
    await expect(issue(id, "support_session", { params: { minutes: 10 }, phrase: "ML-9001" })).rejects.toThrow(/not supported|MDM_UNAVAILABLE/);
  });
});

describe("C3 kiosk app", () => {
  it("policy carries kioskApp (stable version) and heartbeat carries kioskAppVersionCode", async () => {
    const a = await enrolledAgent(t);
    let p = await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId);
    expect("kioskApp" in p.json).toBe(false);
    expect("kioskAppVersionCode" in (await hb(a)).json).toBe(false);

    const appId = await mkApp("co.passportos.counter", [
      { vc: 12, name: "1.2", channel: "stable" },
      { vc: 13, name: "1.3", channel: "test" },
      { vc: 14, name: "1.4", channel: "stable", status: "pending_approval" },
    ]);
    p = await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId);
    expect(p.json.version).toBe(1);
    expect(p.json.kioskApp).toEqual({ appId, packageName: "co.passportos.counter", versionCode: 12, versionName: "1.2" });
    expect((await hb(a)).json.kioskAppVersionCode).toBe(12);

    // A new stable release needs no policy change or approval: setRelease is standard.
    const r: any = await t.mutation(internal.agent.catalog.setRelease, { actor: admin, args: { appId: appId as any, versionCode: 13, channel: "stable" } });
    expect(r.ok).toBe(true);
    p = await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId);
    expect(p.json.version).toBe(1);
    expect(p.json.kioskApp.versionCode).toBe(13);
    expect((await hb(a)).json.kioskAppVersionCode).toBe(13);
  });
});

describe("telemetry supportSession", () => {
  it("stores it on the snapshot and audits a PIN session once per startedAt", async () => {
    const a = await enrolledAgent(t);
    const now = Date.now();
    const ss = { startedAt: now, until: now + 300_000, by: "pin" };
    await hb(a, { supportSession: ss });
    await hb(a, { supportSession: ss });
    const snap: any = await t.run((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q: any) => q.eq("deviceId", a.deviceId)).first());
    expect(snap.supportSession).toEqual(ss);
    const count = async () =>
      (await t.run((ctx) => ctx.db.query("auditLog").collect())).filter((e: any) => e.action === "agent.support.pin") as any[];
    let rows = await count();
    expect(rows).toHaveLength(1);
    expect(rows[0].actorSub).toBe(`agent:${a.agentDeviceId}`);
    await hb(a, { supportSession: { startedAt: now + 1, until: now + 300_001, by: "pin" } });
    expect(await count()).toHaveLength(2);
    // Remote sessions are not audited here, and an ended session clears the field.
    await hb(a, { supportSession: { startedAt: now + 9, until: now + 600_000, by: "remote" } });
    expect(await count()).toHaveLength(2);
    await hb(a, {});
    const after: any = await t.run((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q: any) => q.eq("deviceId", a.deviceId)).first());
    expect(after.supportSession).toBeUndefined();
    // Junk is dropped, not rejected.
    expect((await hb(a, { supportSession: { startedAt: 1, until: 2, by: "x" } })).status).toBe(200);
  });
});

describe("MyMoonlit gaps: command labels and supportPinSet", () => {
  it("mdm.command.list rows carry a label", async () => {
    const a = await enrolledAgent(t);
    await issue(a.deviceId, "support_session", { params: { minutes: 15 }, phrase: a.assetTag });
    const list: any = await t.query(internal.mdm.commands.list, { actor: admin, args: { deviceId: a.deviceId } });
    expect(list.items[0]).toMatchObject({ type: "support_session", label: "Open support mode" });
  });

  it("devices.get reports supportPinSet without exposing the hash", async () => {
    const a = await enrolledAgent(t);
    const before: any = await t.query(internal.devices.get, { actor: admin, args: { deviceId: a.deviceId } });
    expect(before.supportPinSet).toBe(false);
    expect(before.exitCodeCount).toBe(0);
    await t.run(async (ctx) => {
      const ag = await ctx.db.query("agentDevices").withIndex("by_device", (q) => q.eq("deviceId", a.deviceId)).first();
      await ctx.db.patch(ag!._id, { supportPin: { alg: "pbkdf2-sha256", iterations: 210000, salt: "AAAAAAAAAAAAAAAAAAAAAA", hash: "A".repeat(43) } });
    });
    const after: any = await t.query(internal.devices.get, { actor: admin, args: { deviceId: a.deviceId } });
    expect(after.supportPinSet).toBe(true);
    expect(JSON.stringify(after)).not.toContain("pbkdf2");
  });
});

describe("install telemetry", () => {
  const snapOf = (a: { deviceId: any }) => t.run((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q: any) => q.eq("deviceId", a.deviceId)).first()) as Promise<any>;
  const audits = async (action: string) => (await t.run((ctx) => ctx.db.query("auditLog").collect())).filter((e: any) => e.action === action) as any[];

  it("stores install on the snapshot, keeps it when absent, and drops junk", async () => {
    const a = await enrolledAgent(t);
    const at = Date.now();
    await hb(a, { install: { package: "co.passportos.counter", versionCode: 2, state: "downloading", pct: 42, at, extra: "x" } });
    expect((await snapOf(a)).install).toEqual({ package: "co.passportos.counter", versionCode: 2, state: "downloading", pct: 42, at });
    await hb(a, {});
    expect((await snapOf(a)).install.state).toBe("downloading");
    await hb(a, { install: { package: "p.q", state: "bogus", at } });
    expect((await snapOf(a)).install.package).toBe("co.passportos.counter");
    await hb(a, { install: { package: "p.q", state: "installing", message: "m".repeat(500), at: at + 1 } });
    expect((await snapOf(a)).install.message).toHaveLength(200);
  });

  it("audits failed and needs_user_action once per at, without the message", async () => {
    const a = await enrolledAgent(t);
    const at = Date.now();
    const failed = { package: "co.passportos.counter", versionCode: 2, state: "failed", code: "install_timeout", message: "secret detail", at };
    await hb(a, { install: failed });
    await hb(a, { install: failed });
    const rows = await audits("agent.install.failed");
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toEqual({ package: "co.passportos.counter", versionCode: 2, code: "install_timeout" });
    expect(rows[0].deviceId).toBe(a.deviceId);
    await hb(a, { install: { ...failed, state: "needs_user_action", code: undefined, at: at + 10 } });
    expect(await audits("agent.install.needs_user_action")).toHaveLength(1);
    await hb(a, { install: { ...failed, state: "installed", at: at + 20 } });
    expect(await audits("agent.install.installed")).toHaveLength(0);
  });
});
