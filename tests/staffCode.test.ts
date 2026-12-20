import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { agentCall, enrolledAgent } from "./agentHelpers";
import { admin, setup, type T } from "./mdmSetup";

let t: T;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-19T12:00:00Z"));
  t = setup();
});
afterEach(() => vi.useRealTimers());

const b64 = (n: number, c: number) => Buffer.from(new Uint8Array(n).fill(c)).toString("base64url");
const pin = (c = 1, iterations = 100_000) => ({ alg: "pbkdf2-sha256", iterations, salt: b64(16, c), hash: b64(32, c + 1) });
const set = (p: any, phrase = "staff code", actor: any = admin) => t.mutation(internal.agent.staffCode.set, { actor, args: { pin: p, phrase } }) as Promise<any>;
const get = () => t.query(internal.agent.staffCode.get, { actor: admin, args: {} }) as Promise<any>;
const policy = async (a: any) => (await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId)).json as any;
const audits = async (action: string) => (await t.run((ctx) => ctx.db.query("auditLog").collect())).filter((e: any) => e.action === action) as any[];

describe("Moonlit staff code", () => {
  it("is portal-only, admin, needs the phrase, and refuses plaintext", async () => {
    await expect(set(pin(), "staff code", { ...admin, via: "apikey" })).rejects.toThrow(/portal/);
    await expect(set(pin(), "staff code", { ...admin, via: undefined })).rejects.toThrow(/portal/);
    await expect(set(pin(), "nope")).rejects.toThrow(/staff code/);
    for (const bad of ["1945", { pin: "1945" }, { ...pin(), iterations: 1000 }, { ...pin(), salt: b64(8, 1) }]) await expect(set(bad)).rejects.toThrow(/pin/);
    expect(await get()).toEqual({ set: false });
  });

  it("set is audited without the hash and get never returns it", async () => {
    expect((await set(pin())).replaced).toBe(false);
    expect((await set(pin(2))).replaced).toBe(true);
    const g = await get();
    expect(g.set).toBe(true);
    expect(JSON.stringify(g)).not.toContain(b64(16, 2));
    const a = await audits("agent.staffCode.set");
    expect(a).toHaveLength(2);
    expect(JSON.stringify(a)).not.toContain(b64(32, 3));
  });

  it("reaches every tablet as a staff-role supportPin and bumps the policy version", async () => {
    const a = await enrolledAgent(t);
    const before = await policy(a);
    expect(before.supportPins.find((x: any) => x.id === "staff")).toBeUndefined();
    await set(pin(5));
    const after = await policy(a);
    expect(after.version).not.toBe(before.version);
    expect(after.supportPins.find((x: any) => x.id === "staff")).toEqual({ id: "staff", label: "Moonlit staff", role: "staff", ...pin(5) });
  });

  it("seedDefault sets it once and never overwrites", async () => {
    expect(await t.mutation(internal.agent.staffCode.seedDefault, { pin: pin(7) })).toEqual({ seeded: true });
    expect(await t.mutation(internal.agent.staffCode.seedDefault, { pin: pin(8) })).toEqual({ seeded: false, reason: "already_set" });
    const a = await enrolledAgent(t);
    expect((await policy(a)).supportPins.find((x: any) => x.id === "staff")).toMatchObject(pin(7));
    await expect(t.mutation(internal.agent.staffCode.seedDefault, { pin: "1945" })).resolves.toEqual({ seeded: false, reason: "already_set" });
  });
});
