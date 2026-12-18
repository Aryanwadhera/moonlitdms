import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { validatePolicyBody } from "../convex/agent/policies";
import { agentCall, enrolledAgent, mkEnrollment, newDeviceKey, register } from "./agentHelpers";
import { admin, mkAgentDevice, mkDevice, setup, type T } from "./mdmSetup";
import { call, newDevice, newT } from "./helpers";

let t: T;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
  t = setup();
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as any).process.env.DMS_SUPPORT_EMAIL;
  delete (globalThis as any).process.env.DMS_SUPPORT_PHONE;
});

const apikey = { ...admin, sub: "apikey:abcd1234", via: "apikey" as const };
const policy = async (a: any) => (await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId)).json as any;
const hb = (a: any, telemetry: any = {}) => agentCall(t, "POST", "/agent/v1/heartbeat", a.key, a.agentDeviceId, { telemetry });
const cmds = (a: any) => agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
const help = (a: any, body: any) => agentCall(t, "POST", "/agent/v1/help", a.key, a.agentDeviceId, body);
const audits = async (action: string) => (await t.run((ctx) => ctx.db.query("auditLog").collect())).filter((e: any) => e.action === action) as any[];
const mkLoc = (name = "Cafe One") => t.run((ctx) => ctx.db.insert("deviceLocations", { name, kind: "passport_store" as const, createdAt: Date.now() }));
const place = (deviceId: any, locationId: any) => t.run((ctx) => ctx.db.patch(deviceId, { locationId }));
const wifi = (locationId: any, o: any, actor: any = admin) => t.mutation(internal.locations.wifiSet, { actor, args: { locationId, ...o } }) as Promise<any>;
const near = (x: number, y: number) => expect(Math.abs(x - y)).toBeLessThanOrEqual(50);
const getAd = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;

describe("policy fields: apps and moonlitWallpaper", () => {
  it("accepts valid values", () => {
    expect(() => validatePolicyBody({ apps: { mode: "open" }, moonlitWallpaper: true })).not.toThrow();
    expect(() => validatePolicyBody({ apps: { mode: "allowlist", allow: ["com.android.chrome", "co.passportos.counter", "a.b_c1"], removeUnlisted: false } })).not.toThrow();
    expect(() => validatePolicyBody({ apps: { mode: "allowlist", allow: [], removeUnlisted: true } })).not.toThrow();
  });

  it("refuses everything else", () => {
    const bad: any[] = [
      { apps: "open" },
      { apps: [] },
      { apps: {} },
      { apps: { mode: "all" } },
      { apps: { mode: "open", extra: 1 } },
      { apps: { mode: "allowlist", allow: "com.a.b" } },
      { apps: { mode: "allowlist", allow: ["nodots"] } },
      { apps: { mode: "allowlist", allow: ["1com.a.b"] } },
      { apps: { mode: "allowlist", allow: ["com..b"] } },
      { apps: { mode: "allowlist", allow: ["com.a-b.c"] } },
      { apps: { mode: "allowlist", allow: [5] } },
      { apps: { mode: "allowlist", allow: Array.from({ length: 101 }, (_, i) => `com.app${i}`) } },
      { apps: { mode: "allowlist", removeUnlisted: "yes" } },
      { moonlitWallpaper: "yes" },
    ];
    for (const b of bad) expect(() => validatePolicyBody(b), JSON.stringify(b).slice(0, 80)).toThrow();
    expect(() => validatePolicyBody({ apps: { mode: "allowlist", allow: Array.from({ length: 100 }, (_, i) => `com.app${i}`) } })).not.toThrow();
  });
});

describe("seeds, migration and the demo default", () => {
  it("seeds the Store Lock policy with apps + wallpaper and the demo policy exactly", async () => {
    await t.mutation(internal.agent.policies.list, { actor: admin, args: {} });
    const rows: any[] = await t.run((ctx) => ctx.db.query("agentPolicies").collect());
    const store = rows.find((p) => p.key === "passport-kiosk-agent-v1");
    expect(store.body.apps).toEqual({ mode: "allowlist", allow: [], removeUnlisted: true });
    expect(store.body.moonlitWallpaper).toBe(true);
    expect(() => validatePolicyBody(store.body)).not.toThrow();
    const demo = rows.find((p) => p.key === "moonlit-demo-agent-v1");
    expect(demo.displayName).toBe("Demo (open)");
    expect(demo.body).toEqual({
      apps: { mode: "open" },
      moonlitWallpaper: true,
      statusBarDisabled: false,
      keyguardDisabled: true,
      stayOnWhilePluggedIn: true,
      restrictions: ["no_factory_reset", "no_add_user", "no_install_unknown_sources"],
      heartbeatSeconds: 60,
      pollSeconds: 15,
    });
    expect("kiosk" in demo.body).toBe(false);
    expect(() => validatePolicyBody(demo.body)).not.toThrow();
    // idempotent
    await t.mutation(internal.agent.policies.list, { actor: admin, args: {} });
    expect(await t.run((ctx) => ctx.db.query("agentPolicies").collect())).toHaveLength(2);
  });

  it("migration only PROPOSES the change (awaiting approval), never edits the policy, and is idempotent", async () => {
    const old = { kiosk: { mode: "single_app", package: "co.passportos.counter" }, restrictions: ["no_factory_reset"], heartbeatSeconds: 60 };
    await t.run((ctx) => ctx.db.insert("agentPolicies", { key: "passport-kiosk-agent-v1", displayName: "Passport kiosk", body: old, version: 3, updatedBySub: "x", updatedAt: 1 }));
    const r: any = await t.mutation(internal.agent.migrations.addLockdownFields, {});
    expect(r).toMatchObject({ proposed: true, added: ["apps", "moonlitWallpaper"] });
    const p: any = await t.run((ctx) => ctx.db.query("agentPolicies").withIndex("by_key", (q) => q.eq("key", "passport-kiosk-agent-v1")).first());
    expect(p.version).toBe(3);
    expect(p.body).toEqual(old);
    const c: any = await t.run((ctx) => ctx.db.get(r.commandId));
    expect(c).toMatchObject({ type: "policy_change", tier: "destructive", status: "awaiting_approval", targetKey: "passport-kiosk-agent-v1", requestedBySub: "system" });
    expect(c.params.body).toMatchObject({ ...old, apps: { mode: "allowlist", allow: [], removeUnlisted: true }, moonlitWallpaper: true });
    expect(c.params.changedKeys.sort()).toEqual(["apps", "moonlitWallpaper"]);
    // second run while pending: no duplicate proposal
    expect(await t.mutation(internal.agent.migrations.addLockdownFields, {})).toMatchObject({ proposed: false, reason: "already_pending" });
  });

  it("migration keeps keys an admin already set", async () => {
    await t.run((ctx) =>
      ctx.db.insert("agentPolicies", { key: "passport-kiosk-agent-v1", displayName: "x", body: { apps: { mode: "open" } }, version: 2, updatedBySub: "x", updatedAt: 1 }),
    );
    const r: any = await t.mutation(internal.agent.migrations.addLockdownFields, {});
    expect(r.added).toEqual(["moonlitWallpaper"]);
    const c: any = await t.run((ctx) => ctx.db.get(r.commandId));
    expect(c.params.body.apps).toEqual({ mode: "open" });
  });

  it("a demo device with no policy gets the demo policy on register; others keep the default", async () => {
    const demoDev = await mkDevice(t, { purpose: "demo" });
    const demo = await enrolledAgent(t, { deviceId: demoDev });
    expect((await getAd(demo.agentDeviceId)).policyKey).toBe("moonlit-demo-agent-v1");
    expect((await t.run((ctx) => ctx.db.get(demoDev)))!.mdmPolicyKey).toBe("moonlit-demo-agent-v1");
    const p = await policy(demo);
    expect(p.policy.apps).toEqual({ mode: "open" });
    expect(p.policy.kiosk).toBeUndefined();

    const storeDev = await mkDevice(t, { purpose: "passport_kiosk" });
    const store = await enrolledAgent(t, { deviceId: storeDev });
    expect((await getAd(store.agentDeviceId)).policyKey).toBe("passport-kiosk-agent-v1");
    expect((await policy(store)).policy.apps.mode).toBe("allowlist");
  });

  it("a demo device that already has a policy keeps it, and an explicit enrollment policy wins", async () => {
    const d1 = await mkDevice(t, { purpose: "demo", mdmPolicyKey: "passport-kiosk-agent-v1" });
    const a1 = await enrolledAgent(t, { deviceId: d1 });
    expect((await getAd(a1.agentDeviceId)).policyKey).toBe("passport-kiosk-agent-v1");
    await t.mutation(internal.agent.policies.list, { actor: admin, args: {} });
    await t.run((ctx) => ctx.db.insert("agentPolicies", { key: "custom", displayName: "c", body: {}, version: 1, updatedBySub: "x", updatedAt: 1 }));
    const d2 = await mkDevice(t, { purpose: "demo" });
    const key = await newDeviceKey();
    const token = await mkEnrollment(t, { deviceId: d2, policyKey: "custom" });
    const r = await register(t, token, key, { serial: "HWCUSTOM1" });
    expect((await getAd(r.json.agentDeviceId)).policyKey).toBe("custom");
  });

  it("an autocreated demo device (token purpose demo) gets the demo policy", async () => {
    const key = await newDeviceKey();
    const token = await mkEnrollment(t, { purpose: "demo" });
    const r = await register(t, token, key, { serial: "HWDEMO001", model: "Tab" });
    expect(r.status).toBe(200);
    expect((await getAd(r.json.agentDeviceId)).policyKey).toBe("moonlit-demo-agent-v1");
  });
});

describe("store Wi-Fi", () => {
  it("is portal-only and admin-only", async () => {
    const loc = await mkLoc();
    await expect(wifi(loc, { ssid: "Cafe", security: "wpa2", password: "hunter2hunter2" }, apikey)).rejects.toThrow(/portal/);
    await expect(wifi(loc, { ssid: "Cafe", security: "wpa2", password: "hunter2hunter2" }, { ...admin, via: undefined })).rejects.toThrow(/portal/);
    const ok = await wifi(loc, { ssid: "Cafe", security: "wpa2", password: "hunter2hunter2" });
    await expect(t.mutation(internal.locations.wifiRemove, { actor: apikey, args: { locationId: loc, id: ok.id } })).rejects.toThrow(/portal/);
  });

  it("validates ssid, security and password", async () => {
    const loc = await mkLoc();
    await expect(wifi(loc, { ssid: "", security: "open" })).rejects.toThrow(/ssid/);
    await expect(wifi(loc, { ssid: "x".repeat(33), security: "open" })).rejects.toThrow(/ssid/);
    await expect(wifi(loc, { ssid: "Cafe", security: "wep" })).rejects.toThrow();
    await expect(wifi(loc, { ssid: "Cafe", security: "wpa2" })).rejects.toThrow(/password is required/);
    await expect(wifi(loc, { ssid: "Cafe", security: "wpa2", password: "short" })).rejects.toThrow(/8 to 63/);
    await expect(wifi(loc, { ssid: "Cafe", security: "wpa3", password: "x".repeat(64) })).rejects.toThrow(/8 to 63/);
    await expect(wifi(loc, { ssid: "Cafe", security: "open", password: "whatever12" })).rejects.toThrow(/open network/);
    await expect(wifi(loc, { ssid: "Cafe", security: "wpa2", password: "x".repeat(63) })).resolves.toBeTruthy();
    await expect(wifi(loc, { ssid: "Cafe", security: "open" })).rejects.toThrow(/already has/);
    expect((await wifi(loc, { ssid: "x".repeat(32), security: "open" })).replaced).toBe(false);
  });

  it("adds, replaces by id, keeps the password when none is sent, and caps at 5", async () => {
    const loc = await mkLoc();
    const a = await wifi(loc, { ssid: "One", security: "wpa2", password: "password-one" });
    const r = await wifi(loc, { id: a.id, ssid: "One", security: "wpa2", hidden: true });
    expect(r).toEqual({ id: a.id, replaced: true });
    let row: any = await t.run((ctx) => ctx.db.get(loc));
    expect(row.wifiNetworks).toHaveLength(1);
    expect(row.wifiNetworks[0].hidden).toBe(true);
    expect(row.wifiNetworks[0].password).toBeDefined();
    await expect(wifi(loc, { id: a.id, ssid: "One", security: "open" })).resolves.toBeTruthy(); // becomes open: password dropped
    row = await t.run((ctx) => ctx.db.get(loc));
    expect(row.wifiNetworks[0].password).toBeUndefined();
    await expect(wifi(loc, { id: a.id, ssid: "One", security: "wpa3" })).rejects.toThrow(/password is required/);
    await expect(wifi(loc, { id: "nope", ssid: "Two", security: "open" })).rejects.toThrow(/not found/);
    for (const n of ["Two", "Three", "Four", "Five"]) await wifi(loc, { ssid: n, security: "open" });
    await expect(wifi(loc, { ssid: "Six", security: "open" })).rejects.toThrow(/at most 5/);
  });

  it("stores the password sealed and never returns it from locations.list or locations.get", async () => {
    const loc = await mkLoc();
    await wifi(loc, { ssid: "Cafe", security: "wpa2", password: "super-secret-pw" });
    await wifi(loc, { ssid: "Guest", security: "open" });
    const raw: any = await t.run((ctx) => ctx.db.get(loc));
    expect(JSON.stringify(raw)).not.toContain("super-secret-pw");
    expect(raw.wifiNetworks[0].password).toMatchObject({ v: 1 });
    const list: any = await t.query(internal.locations.list, { actor: admin, args: {} });
    const got: any = await t.query(internal.locations.get, { actor: admin, args: { locationId: loc } });
    for (const out of [list.items[0], got]) {
      expect(JSON.stringify(out)).not.toContain("super-secret-pw");
      expect(JSON.stringify(out)).not.toContain('"ct"');
      expect(out.wifiNetworks).toEqual([
        { id: expect.any(String), ssid: "Cafe", security: "wpa2", hidden: false, hasPassword: true },
        { id: expect.any(String), ssid: "Guest", security: "open", hidden: false, hasPassword: false },
      ]);
      expect(out.exitCodeCount).toBe(0);
    }
  });

  it("audits with ssid and field names only, never the password", async () => {
    const loc = await mkLoc();
    const a = await wifi(loc, { ssid: "Cafe", security: "wpa2", password: "super-secret-pw" });
    await t.mutation(internal.locations.wifiRemove, { actor: admin, args: { locationId: loc, id: a.id } });
    const set = await audits("location.wifi.set");
    const rem = await audits("location.wifi.remove");
    expect(set).toHaveLength(1);
    expect(set[0].meta).toEqual({ ssid: "Cafe", security: "wpa2", hidden: false, passwordChanged: true, replaced: false });
    expect(rem[0].meta).toEqual({ ssid: "Cafe" });
    expect(JSON.stringify(await t.run((ctx) => ctx.db.query("auditLog").collect()))).not.toContain("super-secret-pw");
    await expect(t.mutation(internal.locations.wifiRemove, { actor: admin, args: { locationId: loc, id: a.id } })).rejects.toThrow(/not found/);
  });

  it("GET /agent/v1/policy carries the location's networks with opened passwords, [] otherwise, and the version moves", async () => {
    const a = await enrolledAgent(t);
    expect((await policy(a)).wifiNetworks).toEqual([]); // no location
    const loc = await mkLoc();
    await place(a.deviceId, loc);
    const v0 = (await policy(a)).version;
    expect((await policy(a)).wifiNetworks).toEqual([]);
    const w = await wifi(loc, { ssid: "Cafe", security: "wpa2", hidden: true, password: "super-secret-pw" });
    await wifi(loc, { ssid: "Guest", security: "open" });
    const p = await policy(a);
    expect(p.wifiNetworks).toEqual([
      { ssid: "Cafe", security: "wpa2", hidden: true, password: "super-secret-pw" },
      { ssid: "Guest", security: "open", hidden: false },
    ]);
    expect(p.version).toBeGreaterThan(v0);
    const v1 = p.version;
    await t.mutation(internal.locations.wifiRemove, { actor: admin, args: { locationId: loc, id: w.id } });
    const p2 = await policy(a);
    expect(p2.version).toBeGreaterThan(v1);
    expect(p2.wifiNetworks).toEqual([{ ssid: "Guest", security: "open", hidden: false }]);
    // another location's tablet sees nothing
    const other = await enrolledAgent(t);
    expect((await policy(other)).wifiNetworks).toEqual([]);
  });

  it("works through /api/v1/rpc for a portal token and refuses an API-key actor shape", async () => {
    const rt = newT();
    const loc = await call(rt, "locations.create", { name: "Cafe", kind: "passport_store" });
    const r = await call(rt, "locations.wifi.set", { locationId: loc.locationId, ssid: "Cafe", security: "wpa2", password: "pw-12345678" }, { via: "portal" });
    expect(r.replaced).toBe(false);
    const got = await call(rt, "locations.get", { locationId: loc.locationId });
    expect(got.wifiNetworks[0]).toMatchObject({ ssid: "Cafe", hasPassword: true });
    expect(JSON.stringify(got)).not.toContain("pw-12345678");
  });
});

describe("live mode", () => {
  it("mdm.live.start sets liveUntil to now + 10 min, never shortens, audits once per 10 minutes", async () => {
    const a = await mkAgentDevice(t);
    const now = Date.now();
    const r1: any = await t.mutation(internal.agent.live.start, { actor: admin, args: { deviceId: a.deviceId } });
    near(r1.liveUntil, now + 600_000);
    vi.setSystemTime(now + 60_000);
    const r2: any = await t.mutation(internal.agent.live.start, { actor: admin, args: { deviceId: a.deviceId } });
    near(r2.liveUntil, now + 660_000);
    expect(await audits("mdm.live.start")).toHaveLength(1);
    vi.setSystemTime(now + 11 * 60_000);
    await t.mutation(internal.agent.live.start, { actor: admin, args: { deviceId: a.deviceId } });
    expect(await audits("mdm.live.start")).toHaveLength(2);
    expect((await audits("mdm.live.start"))[0].deviceId).toBe(a.deviceId);
  });

  it("an API key may start live mode; a device without an agent is a CONFLICT; retired is refused", async () => {
    const a = await mkAgentDevice(t);
    await expect(t.mutation(internal.agent.live.start, { actor: apikey, args: { deviceId: a.deviceId } })).resolves.toMatchObject({ liveUntil: expect.any(Number) });
    const bare = await mkDevice(t);
    await expect(t.mutation(internal.agent.live.start, { actor: admin, args: { deviceId: bare } })).rejects.toThrow(/not enrolled/);
    const gone = await mkAgentDevice(t, { status: "retired", retiredAt: 1 });
    await expect(t.mutation(internal.agent.live.start, { actor: admin, args: { deviceId: gone.deviceId } })).rejects.toThrow(/retired/);
  });

  it("is reachable by an API key over /api/v1/ext with commands:safe only", async () => {
    const e = await import("../convex/apiKeys");
    expect(e.authorizeExt("mdm.live.start", undefined, ["commands:safe"])).toEqual({ allowed: true });
    expect(e.authorizeExt("mdm.live.start", undefined, ["devices:read"])).toMatchObject({ allowed: false });
  });

  it("heartbeat and commands carry liveUntil only while it is in the future", async () => {
    const a = await enrolledAgent(t);
    expect((await hb(a)).json.liveUntil).toBeUndefined();
    expect((await cmds(a)).json.liveUntil).toBeUndefined();
    const start: any = await t.mutation(internal.agent.live.start, { actor: admin, args: { deviceId: a.deviceId } });
    expect((await hb(a)).json.liveUntil).toBe(start.liveUntil);
    expect((await cmds(a)).json.liveUntil).toBe(start.liveUntil);
    vi.setSystemTime(start.liveUntil + 1);
    expect((await hb(a)).json.liveUntil).toBeUndefined();
    expect((await cmds(a)).json.liveUntil).toBeUndefined();
  });

  it("a command request extends live mode to at least now + 3 min, without shortening it", async () => {
    const a = await enrolledAgent(t);
    const now = Date.now();
    await t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: a.deviceId, type: "sync_now", reason: "t" } });
    near((await getAd(a.agentDeviceId)).liveUntil, now + 180_000);
    near((await cmds(a)).json.liveUntil, now + 180_000);
    await t.mutation(internal.agent.live.start, { actor: admin, args: { deviceId: a.deviceId } });
    const long = (await getAd(a.agentDeviceId)).liveUntil;
    near(long, now + 600_000);
    vi.setSystemTime(now + 1000);
    await t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: a.deviceId, type: "refresh_telemetry", reason: "t" } });
    expect((await getAd(a.agentDeviceId)).liveUntil).toBe(long);
  });
});

describe("Contact Moonlit help requests", () => {
  it("creates a request, audits only the category on the device timeline, returns { id, serverTime }", async () => {
    const a = await enrolledAgent(t);
    const r = await help(a, { category: "network", message: "Wi-Fi keeps dropping", contactName: "Sam", contactPhone: "+1 555 0100" });
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(["id", "serverTime"]);
    const row: any = await t.run((ctx) => ctx.db.get(r.json.id));
    expect(row).toMatchObject({ deviceId: a.deviceId, category: "network", message: "Wi-Fi keeps dropping", contactName: "Sam", contactPhone: "+1 555 0100", status: "open" });
    const e = await audits("agent.help.request");
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ deviceId: a.deviceId, meta: { category: "network" } });
    expect(JSON.stringify(e[0])).not.toContain("Wi-Fi keeps dropping");
    const min = await help(a, { category: "other" });
    expect(min.status).toBe(200);
  });

  it("validates category and lengths", async () => {
    const a = await enrolledAgent(t);
    for (const body of [{}, { category: "billing" }, { category: "app", message: "x".repeat(501) }, { category: "app", contactName: "n".repeat(81) }, { category: "app", contactPhone: "1".repeat(41) }, { category: "app", message: 5 }]) {
      const r = await help(a, body);
      expect(r.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(r.json.error.code).toBe("VALIDATION");
    }
    expect((await help(a, { category: "app", message: "x".repeat(500), contactName: "n".repeat(80), contactPhone: "1".repeat(40) })).status).toBe(200);
  });

  it("rate limits to 5 per device per rolling hour", async () => {
    const a = await enrolledAgent(t);
    const b = await enrolledAgent(t);
    for (let i = 0; i < 5; i++) expect((await help(a, { category: "device" })).status).toBe(200);
    const r = await help(a, { category: "device" });
    expect(r.status).toBe(429);
    expect(r.json.error.code).toBe("RATE_LIMITED");
    expect((await help(b, { category: "device" })).status).toBe(200); // per device
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect((await help(a, { category: "device" })).status).toBe(200);
  });

  it("needs a valid device JWT and refuses a revoked agent like /policy", async () => {
    const a = await enrolledAgent(t);
    const other = await enrolledAgent(t);
    expect((await agentCall(t, "POST", "/agent/v1/help", a.key, a.agentDeviceId, { category: "app" }, { noAuth: true })).status).toBe(401);
    expect((await agentCall(t, "POST", "/agent/v1/help", other.key, a.agentDeviceId, { category: "app" })).status).toBe(401); // wrong key
    const body = { category: "app" };
    const raw = JSON.stringify(body);
    const jti = "replay-jti-1";
    expect((await agentCall(t, "POST", "/agent/v1/help", a.key, a.agentDeviceId, body, { jti })).status).toBe(200);
    expect((await agentCall(t, "POST", "/agent/v1/help", a.key, a.agentDeviceId, body, { jti })).status).toBe(401); // jti replay
    expect((await agentCall(t, "POST", "/agent/v1/help", a.key, a.agentDeviceId, body, { bodyOverride: raw.replace("app", "other") })).status).toBe(401); // body hash
    await t.run((ctx) => ctx.db.patch(a.agentDeviceId as any, { revokedAt: Date.now() }));
    const r = await help(a, { category: "app" });
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("AGENT_REVOKED");
  });

  it("help.list filters and includes asset tag + location name; help.resolve closes and audits; devices.get counts open", async () => {
    const a = await enrolledAgent(t);
    const b = await enrolledAgent(t);
    const loc = await mkLoc("Cafe One");
    await place(a.deviceId, loc);
    await help(a, { category: "device", message: "one" });
    vi.setSystemTime(Date.now() + 1000);
    const second = await help(a, { category: "app", message: "two" });
    vi.setSystemTime(Date.now() + 1000);
    await help(b, { category: "other" });
    const all: any = await t.query(internal.agent.help.list, { actor: admin, args: {} });
    expect(all.items).toHaveLength(3);
    expect(all.items[0].category).toBe("other"); // newest first
    const mine = all.items.find((i: any) => i.message === "two");
    expect(mine).toMatchObject({ assetTag: a.assetTag, locationName: "Cafe One", status: "open", deviceId: a.deviceId });
    expect("agentDeviceId" in mine).toBe(false);
    const byDev: any = await t.query(internal.agent.help.list, { actor: admin, args: { deviceId: a.deviceId } });
    expect(byDev.items).toHaveLength(2);
    expect((await t.query(internal.agent.help.list, { actor: admin, args: { limit: 1 } }) as any).items).toHaveLength(1);

    const dev = async () => (await t.query(internal.devices.get, { actor: admin, args: { deviceId: a.deviceId } })) as any;
    expect((await dev()).openHelpRequests).toBe(2);
    await t.mutation(internal.agent.help.resolve, { actor: admin, args: { id: second.json.id, note: "Called them" } });
    expect((await dev()).openHelpRequests).toBe(1);
    const open: any = await t.query(internal.agent.help.list, { actor: admin, args: { status: "open" } });
    expect(open.items).toHaveLength(2);
    const done: any = await t.query(internal.agent.help.list, { actor: admin, args: { status: "resolved" } });
    expect(done.items).toHaveLength(1);
    expect(done.items[0]).toMatchObject({ resolvedBySub: "sub_admin1", resolvedByName: "Admin One", resolveNote: "Called them" });
    const both: any = await t.query(internal.agent.help.list, { actor: admin, args: { status: "open", deviceId: a.deviceId } });
    expect(both.items).toHaveLength(1);
    const e = await audits("help.resolve");
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ actorSub: "sub_admin1", deviceId: a.deviceId });
    await expect(t.mutation(internal.agent.help.resolve, { actor: admin, args: { id: second.json.id } })).rejects.toThrow(/already resolved/);
  });

  it("GET /agent/v1/policy carries support from env, and omits it when neither is set", async () => {
    const a = await enrolledAgent(t);
    expect("support" in (await policy(a))).toBe(false);
    const env = (globalThis as any).process.env;
    env.DMS_SUPPORT_EMAIL = "help@moonlit.example";
    expect((await policy(a)).support).toEqual({ email: "help@moonlit.example" });
    env.DMS_SUPPORT_PHONE = "+1 555 0199";
    expect((await policy(a)).support).toEqual({ email: "help@moonlit.example", phone: "+1 555 0199" });
    delete env.DMS_SUPPORT_EMAIL;
    expect((await policy(a)).support).toEqual({ phone: "+1 555 0199" });
  });
});

describe("client assignment", () => {
  const mk = (over: any = {}) => t.mutation(internal.devices.create, { actor: admin, args: newDevice(over) as any }) as Promise<any>;
  const upd = (deviceId: any, patch: any, actor: any = admin) => t.mutation(internal.devices.update, { actor, args: { deviceId, patch } }) as Promise<any>;
  const get = (deviceId: any) => t.query(internal.devices.get, { actor: admin, args: { deviceId } }) as Promise<any>;

  it("create and update accept clientId + clientName, clear with null, and audit field names", async () => {
    const { deviceId } = await mk({ clientId: "k17abc9", clientName: "Cafe One Ltd" });
    expect(await get(deviceId)).toMatchObject({ clientId: "k17abc9", clientName: "Cafe One Ltd" });
    expect((await audits("device.create"))[0].meta.fields).toEqual(expect.arrayContaining(["clientId", "clientName"]));
    await upd(deviceId, { clientName: "Cafe One Limited" });
    expect((await get(deviceId)).clientName).toBe("Cafe One Limited");
    await upd(deviceId, { clientId: null, clientName: null });
    const d = await get(deviceId);
    expect(d.clientId).toBeUndefined();
    expect(d.clientName).toBeUndefined();
    const last = (await audits("device.update")).at(-1);
    expect(last.meta.fields).toEqual(["clientId", "clientName"]);
    expect(JSON.stringify(last.meta)).not.toContain("Cafe One");
    await upd(deviceId, { clientId: "abc", clientName: "X" });
    await upd(deviceId, { clientId: "def" }); // reassign keeps the snapshot until updated
    expect((await get(deviceId)).clientId).toBe("def");
  });

  it("validates id shape and lengths, and keeps clientName tied to a clientId", async () => {
    await expect(mk({ clientId: "has space" })).rejects.toThrow(/clientId/);
    await expect(mk({ clientId: "a-b" })).rejects.toThrow(/clientId/);
    await expect(mk({ clientId: "a".repeat(65) })).rejects.toThrow(/clientId/);
    await expect(mk({ clientId: "a".repeat(64) })).resolves.toBeTruthy();
    await expect(mk({ clientId: "ok1", clientName: "n".repeat(121) })).rejects.toThrow(/clientName/);
    await expect(mk({ clientName: "No id" })).rejects.toThrow(/clientId/);
    const { deviceId } = await mk({ clientId: "ok2", clientName: "Name" });
    await expect(upd(deviceId, { clientId: null })).rejects.toThrow(/clientId/);
    await expect(upd(deviceId, { clientId: "bad id" })).rejects.toThrow(/clientId/);
  });

  it("devices.list filters by clientId and returns it in the summary", async () => {
    await mk({ clientId: "c1", clientName: "One" });
    await mk({ clientId: "c1", clientName: "One" });
    await mk({ clientId: "c2", clientName: "Two" });
    await mk();
    const r: any = await t.query(internal.devices.list, { actor: admin, args: { clientId: "c1" } });
    expect(r.items).toHaveLength(2);
    expect(r.items.every((d: any) => d.clientId === "c1" && d.clientName === "One")).toBe(true);
    expect(((await t.query(internal.devices.list, { actor: admin, args: { clientId: "nope" } })) as any).items).toHaveLength(0);
    const both: any = await t.query(internal.devices.list, { actor: admin, args: { clientId: "c1", status: "in_stock" } });
    expect(both.items).toHaveLength(2);
  });

  it("an API key with inventory:write may set the client fields", async () => {
    const { deviceId } = await mk();
    await expect(upd(deviceId, { clientId: "zz9", clientName: "Z" }, apikey)).resolves.toBeTruthy();
    const { restrictExtDeviceArgs } = await import("../convex/apiKeys");
    expect(() => restrictExtDeviceArgs("devices.update", { deviceId, patch: { clientId: "a", clientName: "b" } })).not.toThrow();
  });

  it("GET /agent/v1/device-info assignment carries clientName", async () => {
    const a = await enrolledAgent(t);
    expect((await agentCall(t, "GET", "/agent/v1/device-info", a.key, a.agentDeviceId)).json.assignment.clientName).toBeUndefined();
    await upd(a.deviceId, { clientId: "k1", clientName: "Cafe One Ltd", assigneeName: "Sam" });
    expect((await agentCall(t, "GET", "/agent/v1/device-info", a.key, a.agentDeviceId)).json.assignment).toEqual({ assigneeName: "Sam", clientName: "Cafe One Ltd" });
  });
});
