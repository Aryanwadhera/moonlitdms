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

const b64 = (n: number, c: number) => Buffer.from(new Uint8Array(n).fill(c)).toString("base64url");
const pin = (c = 1, iterations = 100_000) => ({ alg: "pbkdf2-sha256", iterations, salt: b64(16, c), hash: b64(32, c + 1) });
const mkLoc = (name = "Cafe One") => t.run((ctx) => ctx.db.insert("deviceLocations", { name, kind: "passport_store" as const, createdAt: Date.now() }));
const set = (locationId: any, label: string, p: any, phrase: string, actor: any = admin) =>
  t.mutation(internal.locations.exitCodesSet, { actor, args: { locationId, label, pin: p, phrase } }) as Promise<any>;
const list = (locationId: any) => t.query(internal.locations.exitCodesList, { actor: admin, args: { locationId } }) as Promise<any[]>;
const policy = async (a: any) => (await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId)).json as any;
const hb = (a: any, telemetry: any = {}) => agentCall(t, "POST", "/agent/v1/heartbeat", a.key, a.agentDeviceId, { telemetry });
const audits = async (action: string) => (await t.run((ctx) => ctx.db.query("auditLog").collect())).filter((e: any) => e.action === action) as any[];

describe("exit codes: tiers, phrase, shape", () => {
  it("is portal only, admin, and needs the exact location name", async () => {
    const loc = await mkLoc();
    await expect(set(loc, "Manager", pin(), "Cafe One", { ...admin, via: "apikey" })).rejects.toThrow(/portal/);
    await expect(set(loc, "Manager", pin(), "Cafe One", { ...admin, via: undefined })).rejects.toThrow(/portal/);
    await expect(set(loc, "Manager", pin(), "cafe one")).rejects.toThrow(/location name/);
    await expect(
      t.mutation(internal.locations.exitCodesRemove, { actor: { ...admin, via: "apikey" }, args: { locationId: loc, id: "x", phrase: "Cafe One" } }),
    ).rejects.toThrow(/portal/);
    const ok = await set(loc, "Manager", pin(), "Cafe One");
    await expect(
      t.mutation(internal.locations.exitCodesRemove, { actor: admin, args: { locationId: loc, id: ok.id, phrase: "nope" } }),
    ).rejects.toThrow(/location name/);
    expect(await list(loc)).toHaveLength(1);
  });

  it("rejects plaintext, wrong shapes, weak iterations and bad labels", async () => {
    const loc = await mkLoc();
    for (const bad of ["1234", { pin: "1234" }, { ...pin(), iterations: 1000 }, { ...pin(), alg: "sha256" }, { ...pin(), salt: b64(8, 1) }, { ...pin(), hash: "1234" }]) {
      await expect(set(loc, "Manager", bad, "Cafe One")).rejects.toThrow(/pin/);
    }
    await expect(set(loc, "", pin(), "Cafe One")).rejects.toThrow(/label/);
    await expect(set(loc, "x".repeat(41), pin(), "Cafe One")).rejects.toThrow(/label/);
    expect(await list(loc)).toEqual([]);
  });

  it("list never leaks salt or hash, and locations.list only counts", async () => {
    const loc = await mkLoc();
    await set(loc, "Manager", pin(), "Cafe One");
    const items = await list(loc);
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]).sort()).toEqual(["createdAt", "id", "label"]);
    const all: any = await t.query(internal.locations.list, { actor: admin, args: {} });
    expect(JSON.stringify(all)).not.toContain(b64(16, 1));
    expect(all.items[0].exitCodeCount).toBe(1);
    expect("exitCodes" in all.items[0]).toBe(false);
  });

  it("holds at most 5, and replaces by label (keeping the id)", async () => {
    const loc = await mkLoc();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await set(loc, `Code ${i}`, pin(i + 1), "Cafe One")).id);
    await expect(set(loc, "Code 6", pin(9), "Cafe One")).rejects.toThrow(/at most 5/);
    const r = await set(loc, "code 2", pin(50), "Cafe One"); // same label, other case
    expect(r).toEqual({ id: ids[2], replaced: true });
    const rows = await list(loc);
    expect(rows).toHaveLength(5);
    const stored: any = await t.run((ctx) => ctx.db.get(loc));
    expect(stored.exitCodes.find((c: any) => c.id === ids[2]).pin.salt).toBe(b64(16, 50));
    await t.mutation(internal.locations.exitCodesRemove, { actor: admin, args: { locationId: loc, id: ids[0], phrase: "Cafe One" } });
    expect(await list(loc)).toHaveLength(4);
    await expect(
      t.mutation(internal.locations.exitCodesRemove, { actor: admin, args: { locationId: loc, id: ids[0], phrase: "Cafe One" } }),
    ).rejects.toThrow(/not found/i);
  });

  it("audits with the label only", async () => {
    const loc = await mkLoc();
    const { id } = await set(loc, "Store manager", pin(), "Cafe One");
    await t.mutation(internal.locations.exitCodesRemove, { actor: admin, args: { locationId: loc, id, phrase: "Cafe One" } });
    const s = await audits("location.exitCode.set");
    const r = await audits("location.exitCode.remove");
    expect(s[0].meta).toMatchObject({ label: "Store manager" });
    expect(r[0].meta).toEqual({ label: "Store manager" });
    expect(JSON.stringify([s, r])).not.toContain(b64(32, 2));
  });
});

describe("E3 supportPins and the policy bump", () => {
  it("merges the device PIN with the location codes, keeps supportPin, and bumps on set, remove and a location move", async () => {
    const a = await enrolledAgent(t);
    const locA = await mkLoc("Cafe One");
    const locB = await mkLoc("Cafe Two");
    const devPin = pin(7, 210_000);
    await t.run(async (ctx) => {
      await ctx.db.patch(a.agentDeviceId as any, { supportPin: devPin });
      await ctx.db.patch(a.deviceId, { locationId: locA });
    });
    let p = await policy(a);
    expect(p.supportPins).toEqual([{ id: "device", label: "Device PIN", role: "staff", ...devPin }]);
    expect(p.supportPin).toEqual(devPin);

    const v0 = p.version;
    const { id } = await set(locA, "Manager", pin(3), "Cafe One");
    p = await policy(a);
    expect(p.version).toBe(v0 + 1);
    expect(p.supportPins).toEqual([{ id: "device", label: "Device PIN", role: "staff", ...devPin }, { id, label: "Manager", role: "store", ...pin(3) }]);
    expect((await hb(a)).json.policyVersion).toBe(v0 + 1);

    await set(locA, "Manager", pin(4), "Cafe One"); // replace also bumps
    expect((await policy(a)).version).toBe(v0 + 2);

    // moving to another location swaps the codes and bumps
    await t.mutation(internal.devices.update, { actor: admin, args: { deviceId: a.deviceId, patch: { locationId: locB } } } as any);
    p = await policy(a);
    expect(p.version).toBe(v0 + 3);
    expect(p.supportPins.map((x: any) => x.id)).toEqual(["device"]);
    // an update that does not move it does not bump
    await t.mutation(internal.devices.update, { actor: admin, args: { deviceId: a.deviceId, patch: { notes: "x" } } } as any);
    expect((await policy(a)).version).toBe(v0 + 3);

    await t.mutation(internal.devices.update, { actor: admin, args: { deviceId: a.deviceId, patch: { locationId: locA } } } as any);
    await t.mutation(internal.locations.exitCodesRemove, { actor: admin, args: { locationId: locA, id, phrase: "Cafe One" } });
    p = await policy(a);
    expect(p.version).toBe(v0 + 5);
    expect(p.supportPins.map((x: any) => x.id)).toEqual(["device"]);
  });

  it("works without a device PIN and does not bump other locations' devices", async () => {
    const a = await enrolledAgent(t);
    const b = await enrolledAgent(t);
    const loc = await mkLoc();
    const other = await mkLoc("Elsewhere");
    await t.run(async (ctx) => {
      await ctx.db.patch(a.deviceId, { locationId: loc });
      await ctx.db.patch(b.deviceId, { locationId: other });
    });
    const vb = (await policy(b)).version;
    const { id } = await set(loc, "Owner", pin(), "Cafe One");
    const p = await policy(a);
    expect(p.supportPin).toBeUndefined();
    expect(p.supportPins.map((x: any) => x.id)).toEqual([id]);
    expect((await policy(b)).version).toBe(vb);
  });
});

describe("E4 and E5", () => {
  it("support_session minutes are 5..240", async () => {
    const a = await enrolledAgent(t);
    const issue = (minutes: any) =>
      t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: a.deviceId, type: "support_session", reason: "t", params: { minutes }, phrase: a.assetTag } }) as Promise<any>;
    for (const m of [4, 241, 1.5, "10"]) await expect(issue(m)).rejects.toThrow(/minutes/);
    await expect(issue(5)).resolves.toBeTruthy();
    await expect(issue(240)).resolves.toBeTruthy();
  });

  it("stores codeId/codeLabel and audits a PIN session once per startedAt with { codeLabel, minutes }", async () => {
    const a = await enrolledAgent(t);
    const now = Date.now();
    const ss = { startedAt: now, until: now + 60 * 60_000, by: "pin", codeId: "abc123", codeLabel: "Store manager" };
    await hb(a, { supportSession: ss });
    await hb(a, { supportSession: ss });
    const snap: any = await t.run((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q: any) => q.eq("deviceId", a.deviceId)).first());
    expect(snap.supportSession).toEqual(ss);
    const rows = await audits("agent.support.pin");
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ codeLabel: "Store manager", minutes: 60 });
    expect(rows[0].deviceId).toBe(a.deviceId);
    // remote sessions drop code fields
    await hb(a, { supportSession: { startedAt: now + 5, until: now + 600_000, by: "remote", codeLabel: "x" } });
    const s2: any = await t.run((ctx) => ctx.db.query("mdmSnapshots").withIndex("by_device", (q: any) => q.eq("deviceId", a.deviceId)).first());
    expect(s2.supportSession.codeLabel).toBeUndefined();
    expect(await audits("agent.support.pin")).toHaveLength(1);
  });
});
