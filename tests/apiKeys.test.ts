import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call, rpc } from "./helpers";
import { dump, mkAgentDevice, setup, type T } from "./mdmSetup";

let t: T;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T12:00:30Z"));
  t = setup();
});
afterEach(() => vi.useRealTimers());

const portal = { via: "portal" };
async function mkKey(scopes: string[], extra: Record<string, unknown> = {}) {
  return call(t as any, "apiKeys.create", { name: "Zapier", scopes, ...extra }, portal) as Promise<{ keyId: string; prefix: string; key: string }>;
}
async function ext(key: string, op: string, args: unknown = {}, raw?: string) {
  const res = await t.fetch("/api/v1/ext", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: raw ?? JSON.stringify({ op, args }),
  });
  return { status: res.status, headers: res.headers, json: (await res.json()) as any };
}
const ALL = ["devices:read", "telemetry:read", "inventory:write", "commands:safe", "commands:standard"];

describe("apiKeys ops (portal only)", () => {
  it("creates a key shown once, stores only prefix and HMAC, and lists without the secret", async () => {
    const k = await mkKey(["devices:read"], { expiresAt: Date.now() + 86_400_000 });
    expect(k.key).toMatch(/^mdk_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    expect(k.key.startsWith(`mdk_${k.prefix}_`)).toBe(true);
    const secret = k.key.slice(`mdk_${k.prefix}_`.length);
    const rows = (await t.run((ctx) => ctx.db.query("apiKeys").collect())) as any[];
    expect(rows[0]).toMatchObject({ name: "Zapier", prefix: k.prefix, scopes: ["devices:read"], createdBySub: "sub_admin" });
    expect(rows[0].secretHmac).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([rows, (await dump(t)).auditLog])).not.toContain(secret);
    const list = await call(t as any, "apiKeys.list", {});
    expect(JSON.stringify(list)).not.toContain(secret);
    expect(JSON.stringify(list)).not.toContain(rows[0].secretHmac);
    expect(list.items[0]).toMatchObject({ prefix: k.prefix, scopes: ["devices:read"] });
    expect((await dump(t)).auditLog.map((a: any) => a.action)).toContain("apikey.create");
  });

  it("is refused without via: portal, and validates scopes and expiry", async () => {
    expect((await rpc(t as any, "apiKeys.create", { name: "x", scopes: ["devices:read"] })).status).toBe(403);
    expect((await rpc(t as any, "apiKeys.list", {})).status).toBe(200); // reading the list is harmless
    expect((await rpc(t as any, "apiKeys.create", { name: "x", scopes: ["commands:destructive"] }, portal)).status).toBe(400);
    expect((await rpc(t as any, "apiKeys.create", { name: "x", scopes: [] }, portal)).status).toBe(400);
    expect((await rpc(t as any, "apiKeys.create", { name: "x", scopes: ["devices:read"], expiresAt: Date.now() - 1 }, portal)).status).toBe(400);
    const k = await mkKey(["devices:read"]);
    expect((await rpc(t as any, "apiKeys.revoke", { keyId: k.keyId })).status).toBe(403);
    expect((await rpc(t as any, "apiKeys.revoke", { keyId: k.keyId }, portal)).status).toBe(200);
  });
});

describe("/api/v1/ext", () => {
  it("serves allowed ops by scope", async () => {
    const d = await mkAgentDevice(t);
    const k = await mkKey(["devices:read", "telemetry:read"]);
    const list = await ext(k.key, "devices.list", {});
    expect(list.status).toBe(200);
    expect(list.json.data.items.map((x: any) => x._id)).toContain(d.deviceId);
    expect(list.headers.get("cache-control")).toBe("no-store");
    expect((await ext(k.key, "devices.get", { deviceId: d.deviceId })).status).toBe(200);
    expect((await ext(k.key, "reports.summary", {})).status).toBe(200);
    expect((await ext(k.key, "reports.expiring", { withinDays: 30 })).status).toBe(200);
    expect((await ext(k.key, "mdm.snapshot.get", { deviceId: d.deviceId })).status).toBe(200);
    // missing scope
    const only = await mkKey(["devices:read"]);
    const r = await ext(only.key, "mdm.snapshot.get", { deviceId: d.deviceId });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("FORBIDDEN");
    expect((await ext(only.key, "devices.create", { name: "x", type: "tablet", serial: "S1", purpose: "other" })).status).toBe(403);
  });

  it("inventory:write creates and updates devices, audited as apikey:<prefix>", async () => {
    const k = await mkKey(["inventory:write", "devices:read"]);
    const c = await ext(k.key, "devices.create", { name: "Via API", type: "tablet", serial: "API-1", purpose: "other" });
    expect(c.status).toBe(200);
    expect((await ext(k.key, "devices.update", { deviceId: c.json.data.deviceId, patch: { notes: "hi" } })).status).toBe(200);
    const logs = (await dump(t)).auditLog.filter((a: any) => a.actorSub === `apikey:${k.prefix}`);
    const actions = logs.map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["device.create", "device.update", "apikey.call"]));
    expect(logs.every((a: any) => a.actorName === "Zapier")).toBe(true);
  });

  it("hard-denies everything outside the allowlist, whatever the scopes", async () => {
    const d = await mkAgentDevice(t);
    const k = await mkKey(ALL);
    const attempts: [string, any][] = [
      ["insurance.revealPolicyNumber", { insuranceId: "x" }],
      ["connections.revealIccid", { connectionId: "x" }],
      ["files.createDownloadTicket", { fileId: "x" }],
      ["files.createUploadTicket", {}],
      ["files.delete", {}],
      ["mdm.command.approve", { commandId: "x", phrase: "x" }],
      ["mdm.command.reject", { commandId: "x", reason: "x" }],
      ["mdm.command.request", { deviceId: d.deviceId, type: "ring", reason: "x" }],
      ["mdm.approvals.pending", {}],
      ["apiKeys.create", { name: "evil", scopes: ALL }],
      ["apiKeys.list", {}],
      ["agent.enroll.create", {}],
      ["agent.catalog.finalize", {}],
      ["agent.policy.propose", {}],
      ["audit.list", {}],
      ["devices.setStatus", { deviceId: d.deviceId, status: "retired" }],
      ["devices.importCsv", { rows: [], dryRun: true }],
      ["constructor", {}],
      ["__proto__", {}],
    ];
    for (const [op, args] of attempts) {
      const r = await ext(k.key, op, args);
      expect([op, r.status]).toEqual([op, 403]);
    }
    // protective and destructive commands, with a full-scope key
    for (const type of ["lock", "start_lost_mode", "stop_lost_mode", "wipe", "release", "clear_app_data", "uninstall_app", "reset_unlock_pin", "policy_change", "catalog_publish", "constructor"]) {
      const r = await ext(k.key, "agent.command.issue", { deviceId: d.deviceId, type, phrase: d.assetTag, params: { afterStatus: "retired" } });
      expect([type, r.status]).toEqual([type, 403]);
    }
    const cmds = await t.run((ctx) => ctx.db.query("mdmCommands").collect());
    expect(cmds).toHaveLength(0);
  });

  it("agent.command.issue: safe needs commands:safe, standard needs commands:standard and no phrase", async () => {
    const d = await mkAgentDevice(t);
    const safe = await mkKey(["commands:safe"]);
    const std = await mkKey(["commands:standard"]);
    const ring = await ext(safe.key, "agent.command.issue", { deviceId: d.deviceId, type: "ring", params: { seconds: 3 }, reason: "find it" });
    expect(ring.status).toBe(200);
    expect(ring.json.data.status).toBe("pending");
    expect((await ext(safe.key, "agent.command.issue", { deviceId: d.deviceId, type: "reboot" })).status).toBe(403);
    expect((await ext(std.key, "agent.command.issue", { deviceId: d.deviceId, type: "ring" })).status).toBe(403);
    const reboot = await ext(std.key, "agent.command.issue", { deviceId: d.deviceId, type: "reboot" });
    expect(reboot.status).toBe(200);
    const cmd: any = await t.run((ctx) => ctx.db.get(reboot.json.data.commandId));
    expect(cmd).toMatchObject({ type: "reboot", tier: "standard", via: "apikey", requestedBySub: `apikey:${std.prefix}`, reason: "API key Zapier" });
    // bad args are a validation error, not a crash
    expect((await ext(safe.key, "agent.command.issue", { deviceId: "nope", type: "ring" })).status).toBe(400);
    expect((await ext(safe.key, "agent.command.issue", { deviceId: d.deviceId, type: "ring", params: { seconds: 999 } })).status).toBe(400);
  });

  it("records lastUsedAt", async () => {
    const k = await mkKey(["devices:read"]);
    expect(((await t.run((ctx) => ctx.db.get(k.keyId as any))) as any).lastUsedAt).toBeUndefined();
    await ext(k.key, "reports.summary", {});
    expect(Math.abs(((await t.run((ctx) => ctx.db.get(k.keyId as any))) as any).lastUsedAt - Date.now())).toBeLessThan(50);
  });

  it("rate limits to 120 requests per minute per key, then resets", async () => {
    const k = await mkKey(["devices:read"]);
    const other = await mkKey(["devices:read"]);
    for (let i = 0; i < 120; i++) expect((await ext(k.key, "reports.summary", {})).status).toBe(200);
    const over = await ext(k.key, "reports.summary", {});
    expect(over.status).toBe(429);
    expect(over.json.error.code).toBe("RATE_LIMITED");
    expect(over.headers.get("retry-after")).toBe("60");
    expect((await ext(other.key, "reports.summary", {})).status).toBe(200); // per key
    vi.setSystemTime(Date.now() + 60_000);
    expect((await ext(k.key, "reports.summary", {})).status).toBe(200);
  });

  it("refuses revoked, expired, unknown and malformed keys", async () => {
    const revoked = await mkKey(["devices:read"]);
    expect((await ext(revoked.key, "reports.summary")).status).toBe(200);
    await call(t as any, "apiKeys.revoke", { keyId: revoked.keyId }, portal);
    expect((await ext(revoked.key, "reports.summary")).status).toBe(401);

    const soon = await mkKey(["devices:read"], { expiresAt: Date.now() + 5000 });
    expect((await ext(soon.key, "reports.summary")).status).toBe(200);
    vi.setSystemTime(Date.now() + 6000);
    expect((await ext(soon.key, "reports.summary")).status).toBe(401);

    const live = await mkKey(["devices:read"]);
    const forged = `mdk_${live.prefix}_${"A".repeat(43)}`;
    expect((await ext(forged, "reports.summary")).status).toBe(401);
    expect((await ext("mdk_deadbeef_" + "A".repeat(43), "reports.summary")).status).toBe(401);
    expect((await ext("not-a-key", "reports.summary")).status).toBe(401);
    const noAuth = await t.fetch("/api/v1/ext", { method: "POST", body: JSON.stringify({ op: "reports.summary" }) });
    expect(noAuth.status).toBe(401);
    // an RPC JWT is not an API key, and an API key is not an RPC JWT
    const rpcWithKey = await t.fetch("/api/v1/rpc", { method: "POST", headers: { authorization: `Bearer ${live.key}` }, body: JSON.stringify({ op: "reports.summary" }) });
    expect(rpcWithKey.status).toBe(401);
    expect((await ext(live.key, "reports.summary", {}, "not json")).status).toBe(400);
  });
});
