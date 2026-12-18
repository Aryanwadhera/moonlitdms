import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { validatePolicyBody } from "../convex/agent/policies";
import { COMMAND_CATALOG, commandLabel } from "../convex/mdm/catalog";
import { authorizeExt } from "../convex/apiKeys";
import { agentCall, enrolledAgent } from "./agentHelpers";
import { admin, mkDevice, setup, type T } from "./mdmSetup";

let t: T;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  t = setup();
});
afterEach(() => vi.useRealTimers());

const demoAgent = async () => {
  const deviceId = await mkDevice(t, { purpose: "demo" });
  return enrolledAgent(t, { deviceId });
};
const setFull = (deviceId: any, enabled: boolean, o: { actor?: any; reason?: string } = {}) =>
  t.mutation(internal.devices.setFullUnlock, { actor: o.actor ?? admin, args: { deviceId, enabled, reason: o.reason ?? "demo day" } }) as Promise<any>;
const policy = async (a: any) => (await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId)).json as any;
const hb = (a: any, telemetry: any = {}) => agentCall(t, "POST", "/agent/v1/heartbeat", a.key, a.agentDeviceId, { telemetry });
const audits = async (action: string) => (await t.run((ctx) => ctx.db.query("auditLog").collect())).filter((e: any) => e.action === action) as any[];

describe("devices.setFullUnlock", () => {
  it("is portal only, admin, needs a reason, and only enables for demo devices", async () => {
    const a = await demoAgent();
    await expect(setFull(a.deviceId, true, { actor: { ...admin, via: "apikey" } })).rejects.toThrow(/portal/);
    await expect(setFull(a.deviceId, true, { actor: { ...admin, via: undefined } })).rejects.toThrow(/portal/);
    await expect(setFull(a.deviceId, true, { reason: "  " })).rejects.toThrow(/reason/);
    const store = await enrolledAgent(t);
    await expect(setFull(store.deviceId, true)).rejects.toThrow(/demo/);
    // turning it off is always allowed
    await expect(setFull(store.deviceId, false)).resolves.toMatchObject({ ok: true });
    expect((await t.run((ctx) => ctx.db.get(a.deviceId)))!.fullUnlock).toBeUndefined();
  });

  it("audits device.fullUnlock.set with enabled and reason only, and devices.get returns the flag", async () => {
    const a = await demoAgent();
    expect(((await t.query(internal.devices.get, { actor: admin, args: { deviceId: a.deviceId } })) as any).fullUnlock).toBe(false);
    await setFull(a.deviceId, true, { reason: "founder demo" });
    const rows = await audits("device.fullUnlock.set");
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toEqual({ enabled: true, reason: "founder demo" });
    expect(rows[0].actorSub).toBe(admin.sub);
    expect(((await t.query(internal.devices.get, { actor: admin, args: { deviceId: a.deviceId } })) as any).fullUnlock).toBe(true);
  });

  it("is not reachable through an API key", () => {
    expect(authorizeExt("devices.setFullUnlock", undefined, ["devices:read", "inventory:write", "commands:safe", "commands:standard"])).toMatchObject({ allowed: false });
  });
});

describe("policy response and version", () => {
  it("adds fullUnlock only while the flag is on and the device is a demo unit, and moves the version", async () => {
    const a = await demoAgent();
    let p = await policy(a);
    expect("fullUnlock" in p).toBe(false);
    const v0 = p.version;
    await setFull(a.deviceId, true);
    p = await policy(a);
    expect(p.fullUnlock).toBe(true);
    expect(p.version).toBe(v0 + 1);
    expect((await hb(a)).json.policyVersion).toBe(v0 + 1);
    await setFull(a.deviceId, false);
    p = await policy(a);
    expect("fullUnlock" in p).toBe(false);
    expect(p.version).toBe(v0 + 2);
  });

  it("omits fullUnlock when the flag is set on a device that is not (or no longer) demo", async () => {
    const a = await demoAgent();
    await setFull(a.deviceId, true);
    await t.run((ctx) => ctx.db.patch(a.deviceId, { purpose: "passport_kiosk" }));
    expect("fullUnlock" in (await policy(a))).toBe(false);
  });

  it("a purpose change away from demo clears the flag, bumps the version and is audited", async () => {
    const a = await demoAgent();
    await setFull(a.deviceId, true);
    const v1 = (await policy(a)).version;
    await t.mutation(internal.devices.update, { actor: admin, args: { deviceId: a.deviceId, patch: { notes: "x" } } } as any);
    expect((await t.run((ctx) => ctx.db.get(a.deviceId)))!.fullUnlock).toBe(true);
    await t.mutation(internal.devices.update, { actor: admin, args: { deviceId: a.deviceId, patch: { purpose: "passport_kiosk" } } } as any);
    expect((await t.run((ctx) => ctx.db.get(a.deviceId)))!.fullUnlock).toBeUndefined();
    expect((await policy(a)).version).toBe(v1 + 1);
    const rows = await audits("device.fullUnlock.set");
    expect(rows.map((r) => r.meta.enabled)).toEqual([true, false]);
  });
});

describe("Store Lock (Preview) seed", () => {
  it("is the store policy with the Passport demo kiosk package, and seeding is idempotent", async () => {
    await t.mutation(internal.agent.policies.list, { actor: admin, args: {} });
    await t.mutation(internal.agent.policies.list, { actor: admin, args: {} });
    const rows: any[] = await t.run((ctx) => ctx.db.query("agentPolicies").collect());
    expect(rows.filter((p) => p.key === "passport-demo-lock-v1")).toHaveLength(1);
    const store = rows.find((p) => p.key === "passport-kiosk-agent-v1");
    const lock = rows.find((p) => p.key === "passport-demo-lock-v1");
    expect(lock.displayName).toBe("Store Lock (Preview)");
    expect(lock.body).toEqual({ ...store.body, kiosk: { mode: "single_app", package: "co.passportos.counter.demo" } });
    expect(() => validatePolicyBody(lock.body)).not.toThrow();
  });
});

describe("relock command", () => {
  it("is a safe, agent-only command with no phrase, labelled Lock now, allowed to API keys with commands:safe", () => {
    expect(COMMAND_CATALOG.relock).toMatchObject({ tier: "safe", phrase: "none", providers: ["agent"] });
    expect(commandLabel("relock")).toBe("Lock now");
    expect(authorizeExt("agent.command.issue", "relock", ["commands:safe"])).toEqual({ allowed: true });
    expect(authorizeExt("agent.command.issue", "relock", ["commands:standard"])).toMatchObject({ allowed: false });
  });

  it("is delivered to the agent with its label from the portal and from an API key", async () => {
    const a = await demoAgent();
    const portal: any = await t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: a.deviceId, type: "relock", reason: "demo over" } });
    const key: any = await t.mutation(internal.mdm.commands.request, {
      actor: { sub: "apikey:abcd1234", name: "k", role: "staff_admin", via: "apikey" },
      args: { deviceId: a.deviceId, type: "relock", reason: "k" },
    });
    const r = await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
    const got = r.json.commands.filter((c: any) => c.type === "relock");
    expect(got.map((c: any) => c.id).sort()).toEqual([portal.commandId, key.commandId].sort());
    expect(got[0].label).toBe("Lock now");
  });
});

describe("telemetry supportSession.full", () => {
  it("stores full on the snapshot and audits agent.support.full once per startedAt instead of agent.support.pin", async () => {
    const a = await demoAgent();
    const now = Date.now();
    const ss = { startedAt: now, until: now, by: "pin", codeId: "device", codeLabel: "Device PIN", full: true };
    await hb(a, { supportSession: ss });
    await hb(a, { supportSession: ss });
    const snap: any = await t.run((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q: any) => q.eq("deviceId", a.deviceId)).first());
    expect(snap.supportSession.full).toBe(true);
    const full = await audits("agent.support.full");
    expect(full).toHaveLength(1);
    expect(full[0].actorSub).toBe(`agent:${a.agentDeviceId}`);
    expect(full[0].meta).toEqual({ startedAt: now });
    expect(await audits("agent.support.pin")).toHaveLength(0);
    await hb(a, { supportSession: { ...ss, startedAt: now + 1 } });
    expect(await audits("agent.support.full")).toHaveLength(2);
    // a normal timed session still audits agent.support.pin, and full:false is dropped
    await hb(a, { supportSession: { startedAt: now + 5, until: now + 300_000, by: "pin", full: false } });
    expect(await audits("agent.support.pin")).toHaveLength(1);
    const after: any = await t.run((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q: any) => q.eq("deviceId", a.deviceId)).first());
    expect(after.supportSession.full).toBeUndefined();
  });
});
