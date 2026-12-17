import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCall, enrolledAgent } from "./agentHelpers";
import { setup, type T } from "./mdmSetup";

let t: T;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
  t = setup();
});
afterEach(() => vi.useRealTimers());

const get = (a: { key: any; agentDeviceId: string }) => agentCall(t, "GET", "/agent/v1/device-info", a.key, a.agentDeviceId);
const audits = async () => (await t.run((ctx) => ctx.db.query("auditLog").collect())).filter((r: any) => r.action === "agent.deviceInfo.view");

const FORBIDDEN = /^(imei|imei2|iccid|policyNumber|priceCents|premiumCents|coverageLimitCents|deductibleCents|monthlyCostCents|amountClaimedCents|amountPaidCents|notes|warrantyNotes|purposeNote|accountRef|orderRef|currency|files|storageId|wifiMac|ethernetMac|eid|claimNumber|publicKeyJwk|supportPin|supportPins|premiumPeriod)$/i;
const keysDeep = (x: any, out: string[] = []): string[] => {
  if (Array.isArray(x)) x.forEach((i) => keysDeep(i, out));
  else if (x && typeof x === "object")
    for (const [k, v] of Object.entries(x)) {
      out.push(k);
      keysDeep(v, out);
    }
  return out;
};

async function seed() {
  const a = await enrolledAgent(t);
  await t.run(async (ctx) => {
    const locationId = await ctx.db.insert("deviceLocations", { name: "Downtown Store", kind: "passport_store", address: "1 Main St", notes: "SECRET-LOC-NOTE", createdAt: 1 } as any);
    await ctx.db.patch(a.deviceId, {
      locationId,
      assigneeName: "Sam Lee",
      assigneeTeam: "Front desk",
      imei: "356938035643809",
      priceCents: 123456,
      currency: "USD",
      notes: "SECRET-NOTE",
      warrantyNotes: "SECRET-WN",
      vendor: "Best Buy",
      purchaseDate: 1_700_000_000_000,
      warrantyEnd: 1_800_000_000_000,
      warrantyProvider: "Samsung",
      passportLabel: "Counter 1",
    });
    const ins = await ctx.db.insert("deviceInsurance", {
      deviceId: a.deviceId,
      insurer: "Acme",
      policyNumber: { v: 1, iv: "iv", ct: "SEALED-CT" },
      policyNumberLast4: "1234",
      coverageType: "Accidental",
      coverageLimitCents: 999,
      deductibleCents: 50,
      premiumCents: 77,
      premiumPeriod: "monthly",
      currency: "USD",
      startDate: 1_700_000_000_000,
      endDate: 1_790_000_000_000,
      brokerContact: "broker@example.com",
      notes: "SECRET-INS",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    } as any);
    await ctx.db.insert("deviceInsurance", { deviceId: a.deviceId, insurer: "OldCo", currency: "USD", startDate: 1, status: "expired", createdAt: 1, updatedAt: 1 } as any);
    for (const status of ["draft", "filed", "approved", "denied", "paid", "closed"]) {
      await ctx.db.insert("insuranceClaims", { deviceId: a.deviceId, insuranceId: ins, status, incidentDate: 1, amountClaimedCents: 5, currency: "USD", claimNumber: "CL-SECRET", createdAt: 1, updatedAt: 1 } as any);
    }
    await ctx.db.insert("deviceConnections", {
      deviceId: a.deviceId,
      kind: "data_plan",
      provider: "Telco",
      label: "SIM 1",
      iccid: { v: 1, iv: "iv", ct: "SEALED-ICCID" },
      iccidLast4: "5678",
      phoneNumber: "+15551230000",
      planName: "10GB",
      dataAllowance: "10 GB",
      monthlyCostCents: 4000,
      currency: "USD",
      renewalDate: 1_790_000_000_000,
      accountRef: "ACCT-SECRET",
      notes: "SECRET-CONN",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    } as any);
    await ctx.db.insert("deviceConnections", { deviceId: a.deviceId, kind: "data_plan", provider: "Cancelled", status: "cancelled", createdAt: 1, updatedAt: 1 } as any);
    await ctx.db.insert("deviceConnections", { deviceId: a.deviceId, kind: "wifi", provider: "Wifi", status: "active", createdAt: 1, updatedAt: 1 } as any);
  });
  return a;
}

describe("GET /agent/v1/device-info", () => {
  it("returns the agreed shape", async () => {
    const a = await seed();
    const r = await get(a);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.json).toMatchObject({
      device: { assetTag: a.assetTag, type: "tablet", imeiLast4: "3809", status: "deployed", purpose: "passport_kiosk" },
      location: { name: "Downtown Store", address: "1 Main St" },
      assignment: { assigneeName: "Sam Lee", assigneeTeam: "Front desk" },
      purchase: { purchaseDate: 1_700_000_000_000, vendor: "Best Buy" },
      warranty: { warrantyEnd: 1_800_000_000_000, warrantyProvider: "Samsung" },
      insurance: { insurer: "Acme", coverageType: "Accidental", status: "active", policyNumberLast4: "1234", brokerContact: "broker@example.com", openClaims: 3 },
      passport: { label: "Counter 1" },
    });
    expect(typeof r.json.serverTime).toBe("number");
    expect(r.json.dataPlans).toEqual([
      { provider: "Telco", label: "SIM 1", planName: "10GB", phoneNumber: "+15551230000", dataAllowance: "10 GB", renewalDate: 1_790_000_000_000, status: "active", iccidLast4: "5678" },
    ]);
  });

  it("never carries forbidden keys or values, at any depth", async () => {
    const a = await seed();
    const r = await get(a);
    expect(keysDeep(r.json).filter((k) => FORBIDDEN.test(k))).toEqual([]);
    const s = JSON.stringify(r.json);
    for (const x of ["356938035643809", "SEALED", "SECRET", "123456", "4000", "ACCT", "CL-"]) expect(s).not.toContain(x);
  });

  it("omits optional sections and returns [] plans for a bare device", async () => {
    const a = await enrolledAgent(t);
    const r = await get(a);
    expect(r.status).toBe(200);
    expect(r.json.insurance).toBeUndefined();
    expect(r.json.location).toBeUndefined();
    expect(r.json.passport).toBeUndefined();
    expect(r.json.dataPlans).toEqual([]);
  });

  it("is for the calling agent's own device only", async () => {
    const a = await seed();
    const b = await enrolledAgent(t);
    const rb = await get(b);
    expect(rb.json.device.assetTag).toBe(b.assetTag);
    expect(rb.json.insurance).toBeUndefined();
    expect(JSON.stringify(rb.json)).not.toContain("Acme");
    expect((await get(a)).json.device.assetTag).toBe(a.assetTag);
    // b's key cannot act as a
    expect((await agentCall(t, "GET", "/agent/v1/device-info", b.key, a.agentDeviceId)).status).toBe(401);
  });

  it("a revoked agent gets 401 AGENT_REVOKED", async () => {
    const a = await seed();
    await t.run((ctx) => ctx.db.patch(a.agentDeviceId as any, { revokedAt: Date.now() }));
    const r = await get(a);
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("AGENT_REVOKED");
    expect(typeof r.json.serverTime).toBe("number");
  });

  it("requires a signed request", async () => {
    const a = await seed();
    expect((await agentCall(t, "GET", "/agent/v1/device-info", a.key, a.agentDeviceId, undefined, { noAuth: true })).status).toBe(401);
  });

  it("audits agent.deviceInfo.view at most once per 10 minutes", async () => {
    const a = await seed();
    await get(a);
    await get(a);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorSub: `agent:${a.agentDeviceId}`, deviceId: a.deviceId });
    expect(JSON.stringify(rows[0].meta)).not.toMatch(/Acme|1234|5678|SECRET/);
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await get(a);
    expect(await audits()).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await get(a);
    expect(await audits()).toHaveLength(2);
  });
});
