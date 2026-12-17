import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { BATCH } from "../convex/crons";
import { call } from "./helpers";
import { agentCall, enrolledAgent, mkEnrollment, newDeviceKey, register } from "./agentHelpers";
import { admin, dump, getDevice, mkAgentDevice, mkDevice, other, setup, type T } from "./mdmSetup";

let t: T;
const HOUR = 3_600_000;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
  t = setup();
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as any).process.env.AGENT_KIOSK_URL_HOSTS;
});

const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
const hb = (a: { key: any; agentDeviceId: string }, telemetry: any = {}) => agentCall(t, "POST", "/agent/v1/heartbeat", a.key, a.agentDeviceId, { telemetry });
const request = (deviceId: any, type: any, o: { params?: any; phrase?: string; actor?: any } = {}) =>
  t.mutation(internal.mdm.commands.request, { actor: o.actor ?? admin, args: { deviceId, type, reason: "testing", params: o.params, phrase: o.phrase } }) as Promise<any>;
const approve = (commandId: any, phrase: string, actor: any = other) => t.mutation(internal.mdm.commands.approve, { actor, args: { commandId, phrase } }) as Promise<any>;
const row = <R = any>(fn: (ctx: any) => Promise<R>) => t.run(fn);
const b64 = (n: number, fill: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(fill))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const PIN = { alg: "pbkdf2-sha256", iterations: 210000, salt: b64(16, 1), hash: b64(32, 2) };

/** A published stable agent release, so agent.enroll.create can build a QR. */
async function seedAgentRelease() {
  await row(async (ctx) => {
    const storageId = await ctx.storage.store(new Blob([new Uint8Array([0x50, 0x4b, 3, 4])]));
    const appId = await ctx.db.insert("agentApps", { packageName: "company.moonlit.agent", isAgent: true, signingCertSha256: "aa".repeat(32), createdAt: Date.now(), createdBySub: "s" });
    await ctx.db.insert("agentAppVersions", {
      appId,
      packageName: "company.moonlit.agent",
      versionCode: 1,
      versionName: "1",
      sha256: "bb".repeat(32),
      signingCertSha256: "aa".repeat(32),
      storageId,
      size: 4,
      channel: "stable",
      isAgent: true,
      status: "active",
      uploadedBySub: "s",
      createdAt: Date.now(),
    });
  });
}

describe("re-enrollment hijack", () => {
  it("a device with a live agent cannot be re-registered, with a device token or a serial match", async () => {
    const live = await enrolledAgent(t, { serial: "SN-LIVE" });
    const byAsset = await register(t, await mkEnrollment(t, { deviceId: live.deviceId }), await newDeviceKey(), { serial: "SN-LIVE" });
    expect(byAsset.status).toBe(409);
    expect(byAsset.json.error.code).toBe("CONFLICT");
    const bySerial = await register(t, await mkEnrollment(t), await newDeviceKey(), { serial: "sn-live" });
    expect(bySerial.status).toBe(409);
    // an old-looking agent (silent for days) is just as protected
    await row((ctx) => ctx.db.patch(live.agentDeviceId as any, { lastSeenAt: undefined, registeredAt: Date.now() - 30 * 24 * HOUR }));
    expect((await register(t, await mkEnrollment(t, { deviceId: live.deviceId }), await newDeviceKey(), { serial: "SN-LIVE" })).status).toBe(409);
    expect((await hb(live)).status).toBe(200); // the live agent is untouched
  });

  it("after an approved reenroll the device accepts a new registration; the old agent gets AGENT_REVOKED", async () => {
    const live = await enrolledAgent(t, { serial: "SN-RE" });
    await expect(request(live.deviceId, "reenroll", { phrase: live.assetTag })).rejects.toThrow(/REENROLL/);
    await expect(request(live.deviceId, "reenroll", { phrase: `REENROLL ${live.assetTag}`, actor: { ...admin, via: undefined } })).rejects.toThrow(/portal/);
    const r = await request(live.deviceId, "reenroll", { phrase: `REENROLL ${live.assetTag}` });
    expect(r.status).toBe("awaiting_approval");
    expect(((await hb(live)) as any).json.commands).toEqual([]); // not delivered, not executed yet
    expect((await hb(live)).status).toBe(200);
    await expect(approve(r.commandId, live.assetTag, admin)).rejects.toThrow(/different admin/);
    const done = await approve(r.commandId, live.assetTag);
    expect(done.status).toBe("done"); // server-side only
    const dev = (await getDevice(t, live.deviceId))!;
    expect(Math.abs(dev.awaitingReenrollUntil! - (Date.now() + 24 * HOUR))).toBeLessThan(1000);
    const old = await hb(live);
    expect(old.status).toBe(401);
    expect(old.json.error.code).toBe("AGENT_REVOKED");

    const key = await newDeviceKey();
    const reg = await register(t, await mkEnrollment(t, { deviceId: live.deviceId }), key, { serial: "SN-RE" });
    expect(reg.status).toBe(200);
    expect((await getDevice(t, live.deviceId))!.awaitingReenrollUntil).toBeUndefined();
    expect((await agentCall(t, "POST", "/agent/v1/heartbeat", key, reg.json.agentDeviceId, { telemetry: {} })).status).toBe(200);
    const acts = (await dump(t)).auditLog.map((a: any) => a.action);
    expect(acts).toEqual(expect.arrayContaining(["agent.reenroll", "mdm.command.approve"]));
    // the new live agent is protected again
    expect((await register(t, await mkEnrollment(t, { deviceId: live.deviceId }), await newDeviceKey(), { serial: "SN-RE" })).status).toBe(409);
  });

  it("outside the 24 hour window a token cannot bind; a new reenroll request reopens it", async () => {
    const live = await enrolledAgent(t, { serial: "SN-WIN" });
    const r = await request(live.deviceId, "reenroll", { phrase: `REENROLL ${live.assetTag}` });
    await approve(r.commandId, live.assetTag);
    const token = await mkEnrollment(t, { deviceId: live.deviceId, expiresAt: Date.now() + 72 * HOUR });
    vi.setSystemTime(Date.now() + 24 * HOUR + 1000);
    const late = await register(t, token, await newDeviceKey(), { serial: "SN-WIN" });
    expect(late.status).toBe(409);
    expect(late.json.error.message).toMatch(/window/);
    const r2 = await request(live.deviceId, "reenroll", { phrase: `REENROLL ${live.assetTag}` });
    await approve(r2.commandId, live.assetTag);
    expect((await register(t, token, await newDeviceKey(), { serial: "SN-WIN" })).status).toBe(200);
  });

  it("is never available to API keys or as a delivered command", async () => {
    const live = await enrolledAgent(t);
    const k = await call(t as any, "apiKeys.create", { name: "k", scopes: ["commands:safe", "commands:standard"] }, { via: "portal" });
    const res = await t.fetch("/api/v1/ext", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${k.key}` },
      body: JSON.stringify({ op: "agent.command.issue", args: { deviceId: live.deviceId, type: "reenroll", phrase: live.assetTag } }),
    });
    expect(res.status).toBe(403);
  });
});

describe("enroll create (standard tier)", () => {
  it("is portal only, needs the asset tag for a specific device, and validates the support PIN", async () => {
    await seedAgentRelease();
    const dev = await mkDevice(t);
    const tag = (await getDevice(t, dev))!.assetTag;
    const create = (args: any, actor: any = admin) => t.mutation(internal.agent.enroll.create, { actor, args }) as Promise<any>;
    await expect(create({ deviceId: dev, phrase: tag }, { ...admin, via: undefined })).rejects.toThrow(/portal/);
    await expect(create({ deviceId: dev, phrase: tag }, { ...admin, via: "apikey" })).rejects.toThrow(/portal/);
    await expect(create({ deviceId: dev })).rejects.toThrow(/asset tag/);
    await expect(create({ deviceId: dev, phrase: "ML-9999" })).rejects.toThrow(/asset tag/);
    await expect(create({ deviceId: dev, phrase: tag, supportPin: { ...PIN, iterations: 1000 } })).rejects.toThrow(/iterations/);
    await expect(create({ deviceId: dev, phrase: tag, supportPin: { ...PIN, alg: "sha256" } })).rejects.toThrow(/alg/);
    await expect(create({ deviceId: dev, phrase: tag, supportPin: { ...PIN, salt: b64(8, 1) } })).rejects.toThrow(/salt/);
    await expect(create({ deviceId: dev, phrase: tag, supportPin: "1234" })).rejects.toThrow(/pin|supportPin/i);
    expect((await create({ purpose: "demo" })).enrollmentId).toBeTypeOf("string"); // no asset: no phrase
    const ok = await create({ deviceId: dev, phrase: tag, supportPin: PIN });
    const enr = (await row((ctx) => ctx.db.get(ok.enrollmentId))) as any;
    expect(enr.supportPin).toEqual(PIN);
    expect(JSON.stringify((await dump(t)).auditLog)).not.toContain(PIN.hash);
  });

  it("the initial PIN reaches the device through /policy, and a policy without one has no supportPin", async () => {
    await seedAgentRelease();
    const dev = await mkDevice(t, { serial: "SN-PIN" });
    const tag = (await getDevice(t, dev))!.assetTag;
    const e: any = await t.mutation(internal.agent.enroll.create, { actor: admin, args: { deviceId: dev, phrase: tag, supportPin: PIN } });
    const token = JSON.parse(e.qrPayload)["android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE"].enrollToken;
    const key = await newDeviceKey();
    const reg = await register(t, token, key, { serial: "SN-PIN" });
    const p = await agentCall(t, "GET", "/agent/v1/policy", key, reg.json.agentDeviceId);
    expect(p.status).toBe(200);
    expect(p.json.supportPin).toEqual(PIN);
    expect(p.json.policy.adminUnlockPinHash).toBeUndefined();
    expect(JSON.stringify(p.json.policy)).not.toContain(PIN.hash);
    expect(p.json.serverTime).toBeTypeOf("number");
    const plain = await enrolledAgent(t);
    const q = await agentCall(t, "GET", "/agent/v1/policy", plain.key, plain.agentDeviceId);
    expect("supportPin" in q.json).toBe(false);
  });
});

describe("reset_unlock_pin and policy PIN redaction", () => {
  it("takes a hash, never a plaintext PIN; on approval it sets the per-device PIN and bumps the policy version", async () => {
    const a = await enrolledAgent(t);
    const phrase = `RESET_UNLOCK_PIN ${a.assetTag}`;
    await expect(request(a.deviceId, "reset_unlock_pin", { params: { pin: "1234" }, phrase })).rejects.toThrow(/params\.pin/);
    await expect(request(a.deviceId, "reset_unlock_pin", { params: { pinHash: "abc" }, phrase })).rejects.toThrow(/params\.pin/);
    await expect(request(a.deviceId, "reset_unlock_pin", { params: { pin: { ...PIN, iterations: 1 } }, phrase })).rejects.toThrow(/iterations/);
    const before = (await hb(a)).json.policyVersion;
    const r = await request(a.deviceId, "reset_unlock_pin", { params: { pin: PIN }, phrase });
    expect(r.status).toBe("awaiting_approval");
    const pending: any = await t.query(internal.mdm.commands.approvalsPending, { actor: admin, args: {} });
    expect(JSON.stringify(pending)).not.toContain(PIN.hash);
    expect(((await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId)).json as any).supportPin).toBeUndefined();
    const done = await approve(r.commandId, a.assetTag);
    expect(done.status).toBe("done");
    const hbAfter = await hb(a);
    expect(hbAfter.json.policyVersion).toBe(before + 1); // the agent refetches
    expect(hbAfter.json.commands).toEqual([]);
    const p = await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId);
    expect(p.json).toMatchObject({ version: before + 1, supportPin: PIN });
    const c = (await row((ctx) => ctx.db.get(r.commandId))) as any;
    expect(c.params).toEqual({ pinSet: true }); // the hash is not kept on the command
    const all = JSON.stringify([(await dump(t)).auditLog, await t.query(internal.mdm.commands.list, { actor: admin, args: {} })]);
    expect(all).not.toContain(PIN.hash);
    // no live agent, no PIN
    const orphan = await mkDevice(t);
    await expect(request(orphan, "reset_unlock_pin", { params: { pin: PIN }, phrase: "x" })).rejects.toThrow();
  });

  it("a policy body cannot carry a PIN, and a legacy one is stripped from list, get and /policy", async () => {
    const a = await enrolledAgent(t);
    const cur = ((await t.mutation(internal.agent.policies.list, { actor: admin, args: {} })) as any).items[0].body;
    await expect(
      t.mutation(internal.agent.policies.propose, { actor: admin, args: { key: "passport-kiosk-agent-v1", body: { ...cur, adminUnlockPinHash: "x" }, reason: "r" } }),
    ).rejects.toThrow(/per device/);
    await row(async (ctx) => {
      const p = (await ctx.db.query("agentPolicies").collect())[0];
      await ctx.db.patch(p._id, { body: { ...p.body, adminUnlockPinHash: "LEGACYSECRET" } });
    });
    const list = await t.mutation(internal.agent.policies.list, { actor: admin, args: {} });
    const get = await t.mutation(internal.agent.policies.get, { actor: admin, args: { key: "passport-kiosk-agent-v1" } });
    const dev = await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId);
    for (const x of [list, get, dev.json]) expect(JSON.stringify(x)).not.toContain("LEGACYSECRET");
    // proposing the same policy (without the legacy field) is not seen as a change of the PIN field
    await expect(
      t.mutation(internal.agent.policies.propose, { actor: admin, args: { key: "passport-kiosk-agent-v1", body: cur, reason: "r" } }),
    ).rejects.toThrow(/no changes/);
  });
});

describe("AGENT_REVOKED", () => {
  it("is returned for a revoked, released or retired agent, to the holder of the key only", async () => {
    const a = await enrolledAgent(t);
    const b = await enrolledAgent(t);
    const c = await enrolledAgent(t);
    expect((await hb(a)).status).toBe(200);
    await row(async (ctx) => {
      const { revokeAgentsFor } = await import("../convex/agent/util");
      await revokeAgentsFor(ctx, a.deviceId, Date.now());
      await ctx.db.patch(c.deviceId, { status: "retired", retiredAt: Date.now() });
    });
    for (const x of [a, c]) {
      const r = await hb(x);
      expect(r.status).toBe(401);
      expect(r.json).toMatchObject({ ok: false, error: { code: "AGENT_REVOKED" } });
      expect(r.json.serverTime).toBeTypeOf("number");
      expect((await agentCall(t, "GET", "/agent/v1/commands", x.key, x.agentDeviceId)).json.error.code).toBe("AGENT_REVOKED");
      expect((await agentCall(t, "GET", "/agent/v1/policy", x.key, x.agentDeviceId)).json.error.code).toBe("AGENT_REVOKED");
    }
    // a wrong key, or a forged id, only ever learns UNAUTHENTICATED
    const stranger = await newDeviceKey();
    expect((await agentCall(t, "POST", "/agent/v1/heartbeat", stranger, a.agentDeviceId, { telemetry: {} })).json.error.code).toBe("UNAUTHENTICATED");
    expect((await agentCall(t, "POST", "/agent/v1/heartbeat", stranger, "nope", { telemetry: {} })).json.error.code).toBe("UNAUTHENTICATED");
    expect((await agentCall(t, "POST", "/agent/v1/heartbeat", b.key, b.agentDeviceId, { telemetry: {} }, { aud: "other" })).json.error.code).toBe("UNAUTHENTICATED");
    expect((await agentCall(t, "POST", "/agent/v1/heartbeat", b.key, b.agentDeviceId, { telemetry: {} }, { noAuth: true })).json.error.code).toBe("UNAUTHENTICATED");
  });
});

describe("policy assign: server-side freshness", () => {
  const mkPolicy = async (key: string) => {
    const cur = ((await t.mutation(internal.agent.policies.list, { actor: admin, args: {} })) as any).items[0].body;
    const p: any = await t.mutation(internal.agent.policies.propose, { actor: admin, args: { key, body: { ...cur, reportLocation: true }, reason: "new" } });
    await approve(p.commandId, key);
  };
  const assign = (deviceId: any, key: string, actor: any = admin) => t.mutation(internal.agent.policies.assign, { actor, args: { deviceId, key } }) as Promise<any>;

  it("standard only inside 30 minutes of registration and before any assignment; never from policyVersionApplied", async () => {
    await mkPolicy("kiosk-b");
    await mkPolicy("kiosk-c");
    const a = await enrolledAgent(t);
    const first = await assign(a.deviceId, "kiosk-b");
    expect(first.status).toBe("done");
    // the device claims whatever it likes: a second assignment is destructive anyway
    await row((ctx) => ctx.db.patch(a.agentDeviceId as any, { policyVersionApplied: undefined }));
    expect((await assign(a.deviceId, "kiosk-c")).status).toBe("awaiting_approval");

    const late = await enrolledAgent(t);
    vi.setSystemTime(Date.now() + 31 * 60_000);
    await row((ctx) => ctx.db.patch(late.agentDeviceId as any, { policyVersionApplied: undefined, policyKey: undefined }));
    const r = await assign(late.deviceId, "kiosk-b");
    expect(r.status).toBe("awaiting_approval"); // registered more than 30 minutes ago
    await expect(assign(late.deviceId, "kiosk-c", { ...admin, via: undefined })).rejects.toThrow(/portal|already/);

    const fresh = await enrolledAgent(t);
    await row((ctx) => ctx.db.patch(fresh.agentDeviceId as any, { policyVersionApplied: 7 })); // reported value does not make it "not fresh"
    expect((await assign(fresh.deviceId, "kiosk-b")).status).toBe("done");
  });

  it("an approved assignment also counts as an assignment", async () => {
    await mkPolicy("kiosk-b");
    await mkPolicy("kiosk-c");
    const a = await enrolledAgent(t);
    vi.setSystemTime(Date.now() + 40 * 60_000);
    const r = await assign(a.deviceId, "kiosk-b");
    await approve(r.commandId, a.assetTag);
    expect(((await row((ctx) => ctx.db.get(a.agentDeviceId as any))) as any).policyAssignedAt).toBeTypeOf("number");
  });
});

describe("ack carries the server status", () => {
  const ack = (a: any, id: string, status: string) => agentCall(t, "POST", "/agent/v1/commands/ack", a.key, a.agentDeviceId, { id, status });

  it("allows cancelling a received command; the running ack then aborts it", async () => {
    const a = await enrolledAgent(t);
    const c = await request(a.deviceId, "ring");
    expect((await ack(a, c.commandId, "received")).json).toMatchObject({ status: "received" });
    await t.mutation(internal.mdm.commands.cancel, { actor: admin, args: { commandId: c.commandId } });
    expect((await ack(a, c.commandId, "running")).json).toMatchObject({ status: "cancelled" });
    expect((await ack(a, c.commandId, "done")).json).toMatchObject({ status: "cancelled" });
    const r = await request(a.deviceId, "ring");
    await ack(a, r.commandId, "received");
    await ack(a, r.commandId, "running");
    await expect(t.mutation(internal.mdm.commands.cancel, { actor: admin, args: { commandId: r.commandId } })).rejects.toThrow(/cannot be cancelled/);
  });

  it("returns cancelled and expired so the agent can abort", async () => {
    const a = await enrolledAgent(t);
    const ring = await request(a.deviceId, "ring");
    const cancelled = await request(a.deviceId, "show_message", { params: { text: "hi" } });
    await t.mutation(internal.mdm.commands.cancel, { actor: admin, args: { commandId: cancelled.commandId } });
    const x = await ack(a, cancelled.commandId, "received");
    expect(x.status).toBe(200);
    expect(x.json).toMatchObject({ id: cancelled.commandId, status: "cancelled" });
    expect((await ack(a, ring.commandId, "received")).json).toMatchObject({ status: "received" });
    expect((await ack(a, ring.commandId, "running")).json).toMatchObject({ status: "running" });
    expect((await ack(a, ring.commandId, "done")).json).toMatchObject({ status: "done" });
    expect((await ack(a, ring.commandId, "running")).json).toMatchObject({ status: "done" });

    const slow = await request(a.deviceId, "ring");
    vi.setSystemTime(Date.now() + 20 * 60_000); // safe commands are deliverable for 15 minutes; the cron has not run
    const e = await ack(a, slow.commandId, "received");
    expect(e.json).toMatchObject({ id: slow.commandId, status: "expired" });
    expect(e.json.serverTime).toBeTypeOf("number");
    expect(((await row((ctx) => ctx.db.get(slow.commandId))) as any).status).toBe("expired");
  });
});

describe("kiosk.fallbackUrl allowlist", () => {
  const propose = (fallbackUrl: string) => async () => {
    const cur = ((await t.mutation(internal.agent.policies.list, { actor: admin, args: {} })) as any).items[0].body;
    return t.mutation(internal.agent.policies.propose, {
      actor: admin,
      args: { key: "passport-kiosk-agent-v1", body: { ...cur, kiosk: { ...cur.kiosk, fallbackUrl } }, reason: "r" },
    });
  };

  it("must be https with an allowlisted host (default app.passportos.co)", async () => {
    for (const bad of ["http://app.passportos.co/device", "https://evil.example/device", "https://app.passportos.co.evil.example/", "https://u:p@app.passportos.co/", "javascript:alert(1)", "not a url", "https://app.passportos.co:444.evil/"]) {
      await expect(propose(bad)()).rejects.toThrow(/fallbackUrl/);
    }
    expect(((await propose("https://app.passportos.co/other")()) as any).status).toBe("awaiting_approval");
  });

  it("AGENT_KIOSK_URL_HOSTS replaces the default list, and a misconfigured seed fails loudly", async () => {
    (globalThis as any).process.env.AGENT_KIOSK_URL_HOSTS = "kiosk.example, Other.Example";
    await expect(propose("https://app.passportos.co/device")()).rejects.toThrow(); // the seed itself is no longer valid
    await expect(t.mutation(internal.agent.policies.list, { actor: admin, args: {} })).rejects.toThrow(/AGENT_KIOSK_URL_HOSTS/);
    (globalThis as any).process.env.AGENT_KIOSK_URL_HOSTS = "app.passportos.co, kiosk.example";
    expect(((await propose("https://kiosk.example/x")()) as any).status).toBe("awaiting_approval");
  });
});

describe("API-key device writes", () => {
  const mkKey = () => call(t as any, "apiKeys.create", { name: "Zap", scopes: ["inventory:write", "devices:read"] }, { via: "portal" }) as Promise<{ key: string }>;
  const ext = async (key: string, op: string, args: unknown) => {
    const res = await t.fetch("/api/v1/ext", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ op, args }) });
    return { status: res.status, json: (await res.json()) as any };
  };

  it("update: only the inventory fields; status, identity and mdm/passport fields are FORBIDDEN", async () => {
    const k = await mkKey();
    const d = await mkAgentDevice(t, { serial: "KEEP-1", imei: "490154203237518" });
    const before = (await getDevice(t, d.deviceId))!;
    const forbidden: Record<string, unknown> = {
      status: "retired",
      serial: "NEW",
      imei: "356938035643809",
      imei2: "356938035643809",
      wifiMac: "aa:bb:cc:dd:ee:ff",
      ethernetMac: "aa:bb:cc:dd:ee:ff",
      mdmProvider: "fake",
      mdmDeviceName: "x",
      mdmPolicyKey: "x",
      passportStoreDeviceId: "p",
      passportLabel: "p",
      awaitingReenrollUntil: 1,
      type: "phone",
      osName: "x",
      retiredAt: 1,
    };
    for (const [f, val] of Object.entries(forbidden)) {
      const r = await ext(k.key, "devices.update", { deviceId: d.deviceId, patch: { name: "ok", [f]: val } });
      expect([f, r.status, r.json.error?.code]).toEqual([f, 403, "FORBIDDEN"]);
    }
    expect(await getDevice(t, d.deviceId)).toEqual(before); // nothing was applied, not even the allowed field next to it
    const ok = await ext(k.key, "devices.update", {
      deviceId: d.deviceId,
      patch: { name: "Renamed", make: "Samsung", model: "A9", assigneeName: "Sam", assigneeTeam: "Ops", purpose: "demo", purposeNote: "n", notes: "x", vendor: "v", priceCents: 100, currency: "USD", warrantyEnd: 5, orderRef: "o" },
    });
    expect(ok.status).toBe(200);
    expect(await getDevice(t, d.deviceId)).toMatchObject({ name: "Renamed", make: "Samsung", status: before.status, serial: "KEEP-1", mdmProvider: "agent", imei: "490154203237518" });
    // the portal keeps full control
    await call(t as any, "devices.update", { deviceId: d.deviceId, patch: { status: "in_stock" } }, { via: "portal" });
    expect((await getDevice(t, d.deviceId))!.status).toBe("in_stock");
  });

  it("create is forced to in_stock and cannot set mdm or passport links", async () => {
    const k = await mkKey();
    const base = { name: "Via API", type: "tablet", serial: "API-STAT", purpose: "other" };
    const c = await ext(k.key, "devices.create", { ...base, status: "deployed" });
    expect(c.status).toBe(200);
    expect((await getDevice(t, c.json.data.deviceId))!.status).toBe("in_stock");
    const c2 = await ext(k.key, "devices.create", { ...base, serial: "API-RET", status: "retired" });
    const d2 = (await getDevice(t, c2.json.data.deviceId))!;
    expect(d2.status).toBe("in_stock");
    expect(d2.retiredAt).toBeUndefined();
    for (const f of ["mdmProvider", "mdmDeviceName", "passportStoreDeviceId", "passportLabel"]) {
      const r = await ext(k.key, "devices.create", { ...base, serial: `X-${f}`, [f]: "x" });
      expect([f, r.status]).toEqual([f, 403]);
    }
  });
});

describe("cleanup cron", () => {
  it("cleans more than one batch per table by rescheduling itself", async () => {
    const past = Date.now() - 1000;
    const N = BATCH * 2 + 200;
    await row(async (ctx) => {
      for (let i = 0; i < N; i++) await ctx.db.insert("requestNonces", { jti: `n${i}`, expiresAt: past });
      for (let i = 0; i < BATCH + 5; i++) {
        await ctx.db.insert("fileTickets", { jti: `f${i}`, purpose: "upload", actorSub: "s", expiresAt: past } as any);
      }
      const keyId = await ctx.db.insert("apiKeys", { name: "k", prefix: "p", secretHmac: "h", scopes: [], createdBySub: "s", createdAt: 1 });
      for (let i = 0; i < BATCH + 5; i++) await ctx.db.insert("apiKeyRates", { keyId, windowStart: i, count: 1 });
      await ctx.db.insert("requestNonces", { jti: "future", expiresAt: Date.now() + HOUR });
    });
    const first = await t.mutation(internal.crons.cleanupExpired, {});
    expect(first).toMatchObject({ nonces: BATCH, tickets: BATCH, rates: BATCH, rescheduled: true });
    expect(await row((ctx) => ctx.db.query("requestNonces").collect())).toHaveLength(N - BATCH + 1);
    await settle();
    expect((await row((ctx) => ctx.db.query("requestNonces").collect())).map((n: any) => n.jti)).toEqual(["future"]);
    expect(await row((ctx) => ctx.db.query("fileTickets").collect())).toHaveLength(0);
    expect(await row((ctx) => ctx.db.query("apiKeyRates").collect())).toHaveLength(0);
    const idle = await t.mutation(internal.crons.cleanupExpired, {});
    expect(idle).toMatchObject({ nonces: 0, tickets: 0, rates: 0, rescheduled: false });
  });

  it("stops rescheduling after 20 iterations in one run", async () => {
    await row(async (ctx) => {
      for (let i = 0; i < BATCH + 1; i++) await ctx.db.insert("requestNonces", { jti: `n${i}`, expiresAt: Date.now() - 1 });
    });
    expect(await t.mutation(internal.crons.cleanupExpired, { iteration: 19 })).toMatchObject({ nonces: BATCH, rescheduled: false });
  });
});
