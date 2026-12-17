import { expect, test } from "vitest";
import { call, DAY, newDevice, newT, rpc } from "./helpers";

const policy = (deviceId: string, over: Record<string, unknown> = {}) => ({
  deviceId,
  insurer: "Intact",
  policyNumber: "POL-9876543210",
  currency: "CAD",
  startDate: Date.now() - DAY,
  endDate: Date.now() + 100 * DAY,
  ...over,
});

async function setup() {
  const t = newT();
  const { deviceId } = await call(t, "devices.create", newDevice());
  return { t, deviceId };
}

test("a new policy replaces the active one (expired by default, cancelled on request)", async () => {
  const { t, deviceId } = await setup();
  const first = await call(t, "insurance.create", policy(deviceId));
  const second = await call(t, "insurance.create", policy(deviceId, { insurer: "Aviva" }));
  let d = await call(t, "devices.get", { deviceId });
  expect(d.insurance.map((i: any) => [i.insurer, i.status])).toEqual([["Aviva", "active"], ["Intact", "expired"]]);

  await call(t, "insurance.create", policy(deviceId, { insurer: "Co-op", replaceAs: "cancelled" }));
  d = await call(t, "devices.get", { deviceId });
  expect(d.insurance.find((i: any) => i._id === second.insuranceId).status).toBe("cancelled");
  expect(d.insurance.find((i: any) => i._id === first.insuranceId).status).toBe("expired");
  expect(d.insurance.filter((i: any) => i.status === "active")).toHaveLength(1);
});

test("policy numbers never appear in get or list, only the last 4", async () => {
  const { t, deviceId } = await setup();
  await call(t, "insurance.create", policy(deviceId));
  const d = await call(t, "devices.get", { deviceId });
  expect(d.insurance[0].policyNumberLast4).toBe("3210");
  const everything = JSON.stringify([d, await call(t, "devices.list", {}), await call(t, "audit.list", {})]);
  expect(everything).not.toContain("POL-9876543210");
  expect(d.insurance[0].policyNumber).toBeUndefined();
  // stored sealed
  await t.run(async (ctx) => {
    const row = (await ctx.db.query("deviceInsurance").collect())[0];
    expect(JSON.stringify(row)).not.toContain("9876543210");
    expect(row.policyNumber).toMatchObject({ v: 1 });
  });
});

test("reveal returns the number and writes an insurance.reveal audit row without the value", async () => {
  const { t, deviceId } = await setup();
  const { insuranceId } = await call(t, "insurance.create", policy(deviceId));
  expect(await call(t, "insurance.revealPolicyNumber", { insuranceId })).toEqual({ policyNumber: "POL-9876543210" });
  const log = await call(t, "audit.list", { deviceId });
  const reveal = log.items.find((e: any) => e.action === "insurance.reveal");
  expect(reveal).toMatchObject({ actorSub: "sub_admin", targetId: insuranceId });
  expect(JSON.stringify(log)).not.toContain("9876543210");
});

test("update re-seals the policy number, and null clears it", async () => {
  const { t, deviceId } = await setup();
  const { insuranceId } = await call(t, "insurance.create", policy(deviceId));
  await call(t, "insurance.update", { insuranceId, patch: { policyNumber: "NEW-0000-5555", notes: "renewed" } });
  expect(await call(t, "insurance.revealPolicyNumber", { insuranceId })).toEqual({ policyNumber: "NEW-0000-5555" });
  await call(t, "insurance.update", { insuranceId, patch: { policyNumber: null } });
  expect((await rpc(t, "insurance.revealPolicyNumber", { insuranceId })).status).toBe(404);
  const d = await call(t, "devices.get", { deviceId });
  expect("policyNumberLast4" in d.insurance[0]).toBe(false);
});

test("end date before start date is rejected; setStatus keeps one active row", async () => {
  const { t, deviceId } = await setup();
  expect((await rpc(t, "insurance.create", policy(deviceId, { endDate: Date.now() - 10 * DAY }))).json.error.code).toBe("VALIDATION");
  const a = await call(t, "insurance.create", policy(deviceId));
  await call(t, "insurance.setStatus", { insuranceId: a.insuranceId, status: "cancelled" });
  const b = await call(t, "insurance.create", policy(deviceId));
  expect((await rpc(t, "insurance.setStatus", { insuranceId: a.insuranceId, status: "active" })).status).toBe(409);
  await call(t, "insurance.setStatus", { insuranceId: b.insuranceId, status: "expired" });
  await call(t, "insurance.setStatus", { insuranceId: a.insuranceId, status: "active" });
});

test("the daily cron expires active insurance whose end date has passed", async () => {
  const { t, deviceId } = await setup();
  const past = await call(t, "insurance.create", policy(deviceId, { startDate: Date.now() - 20 * DAY, endDate: Date.now() + 1000 }));
  await t.run(async (ctx) => ctx.db.patch(past.insuranceId, { endDate: Date.now() - DAY }));
  const open = await call(t, "devices.create", newDevice());
  await call(t, "insurance.create", policy(open.deviceId, { endDate: undefined }));

  const { internal } = await import("../convex/_generated/api");
  expect(await t.mutation(internal.crons.expireInsurance, {})).toEqual({ expired: 1 });
  const d = await call(t, "devices.get", { deviceId });
  expect(d.insurance[0].status).toBe("expired");
  expect((await call(t, "devices.get", { deviceId: open.deviceId })).insurance[0].status).toBe("active");
  const log = await call(t, "audit.list", { deviceId });
  expect(log.items[0]).toMatchObject({ action: "insurance.expire", actorSub: "system" });
});

test("claims: create and update", async () => {
  const { t, deviceId } = await setup();
  const { insuranceId } = await call(t, "insurance.create", policy(deviceId));
  const { claimId } = await call(t, "claims.create", { insuranceId, incidentDate: Date.now() - DAY, currency: "CAD", amountClaimedCents: 45000 });
  await call(t, "claims.update", { claimId, patch: { status: "filed", claimNumber: "CLM-1", amountPaidCents: null } });
  const d = await call(t, "devices.get", { deviceId });
  expect(d.claims).toHaveLength(1);
  expect(d.claims[0]).toMatchObject({ status: "filed", claimNumber: "CLM-1", amountClaimedCents: 45000, deviceId });
  expect((await rpc(t, "claims.create", { insuranceId, incidentDate: 1, currency: "CAD", amountPaidCents: -5 })).json.error.code).toBe("VALIDATION");
});
