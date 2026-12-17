import { expect, test } from "vitest";
import { call, DAY, newDevice, newT, type T } from "./helpers";

const auditCount = (t: T) => t.run(async (ctx) => (await ctx.db.query("auditLog").collect()).length);

test("every write op adds an audit row, and meta never holds values", async () => {
  const t = newT();
  const step = async (op: string, args: unknown) => {
    const before = await auditCount(t);
    const data = await call(t, op, args);
    expect(await auditCount(t), op).toBeGreaterThan(before);
    return data;
  };

  const loc = await step("locations.create", { name: "HQ", kind: "office" });
  await step("locations.update", { locationId: loc.locationId, patch: { notes: "main office" } });
  const dev = await step("devices.create", newDevice({ locationId: loc.locationId }));
  const deviceId = dev.deviceId;
  await step("devices.update", { deviceId, patch: { model: "SECRET-MODEL-VALUE" } });
  await step("devices.setStatus", { deviceId, status: "deployed" });
  await step("devices.linkPassport", { deviceId, passportStoreDeviceId: "psp_1" });
  await step("devices.unlinkPassport", { deviceId });
  await step("devices.importCsv", { rows: [newDevice()], dryRun: false });
  const ins = await step("insurance.create", { deviceId, insurer: "Intact", policyNumber: "POLICY-12345", currency: "CAD", startDate: 1 });
  await step("insurance.update", { insuranceId: ins.insuranceId, patch: { notes: "n" } });
  await step("insurance.revealPolicyNumber", { insuranceId: ins.insuranceId });
  await step("insurance.setStatus", { insuranceId: ins.insuranceId, status: "cancelled" });
  const claim = await step("claims.create", { insuranceId: ins.insuranceId, incidentDate: 1, currency: "CAD" });
  await step("claims.update", { claimId: claim.claimId, patch: { status: "filed" } });
  const conn = await step("connections.create", { deviceId, kind: "data_plan", provider: "Rogers", iccid: "8912230000123456789" });
  await step("connections.update", { connectionId: conn.connectionId, patch: { planName: "10GB" } });
  await step("connections.revealIccid", { connectionId: conn.connectionId });
  await step("connections.end", { connectionId: conn.connectionId, status: "cancelled" });

  const ticket = await call(t, "files.createUploadTicket", {
    deviceId, ownerType: "device", ownerId: deviceId, kind: "photo", fileName: "a.png", mime: "image/png", size: 3,
  });
  const up = await t.fetch(new URL(ticket.uploadUrl).pathname + new URL(ticket.uploadUrl).search, {
    method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array([1, 2, 3]),
  });
  const { fileId } = await up.json();
  await step("files.createDownloadTicket", { fileId });
  await step("files.delete", { fileId });

  // meta holds field names and context only
  const all = await t.run(async (ctx) => JSON.stringify(await ctx.db.query("auditLog").collect()));
  for (const secret of ["SECRET-MODEL-VALUE", "POLICY-12345", "8912230000123456789", "psp_1"]) expect(all).not.toContain(secret);
  const log = await call(t, "audit.list", { deviceId });
  const update = log.items.find((e: any) => e.action === "device.update");
  expect(update.meta).toEqual({ fields: ["model"] });
  expect(update).toMatchObject({ actorSub: "sub_admin", actorName: "Ada Admin", targetType: "device", targetId: deviceId });
});

test("audit.list is newest first, filters by device, and paginates", async () => {
  const t = newT();
  const a = await call(t, "devices.create", newDevice());
  await call(t, "devices.create", newDevice());
  for (const s of ["deployed", "repair", "in_stock"]) await call(t, "devices.setStatus", { deviceId: a.deviceId, status: s });

  const forA = await call(t, "audit.list", { deviceId: a.deviceId });
  expect(forA.items.map((e: any) => e.action)).toEqual(["device.setStatus", "device.setStatus", "device.setStatus", "device.create"]);
  expect(forA.items.every((e: any) => e.deviceId === a.deviceId)).toBe(true);

  const global = await call(t, "audit.list", {});
  expect(global.items).toHaveLength(5);
  expect(global.items[0].at).toBeGreaterThanOrEqual(global.items[4].at);

  const p1 = await call(t, "audit.list", { limit: 4 });
  expect(p1.items).toHaveLength(4);
  expect(p1.cursor).toBeTypeOf("string");
  const p2 = await call(t, "audit.list", { limit: 4, cursor: p1.cursor });
  expect(p2.items).toHaveLength(1);
  expect(new Set([...p1.items, ...p2.items].map((e: any) => e._id)).size).toBe(5);
});

test("reports.expiring honours the window for warranties, insurance and data plans", async () => {
  const t = newT();
  const now = Date.now();
  const mk = (over: Record<string, unknown>) => call(t, "devices.create", newDevice(over));
  const w10 = await mk({ name: "W10", warrantyEnd: now + 10 * DAY, warrantyProvider: "Samsung Care" });
  await mk({ name: "W40", warrantyEnd: now + 40 * DAY });
  await mk({ name: "Wpast", warrantyEnd: now - 5 * DAY });
  const retired = await mk({ name: "Wretired", warrantyEnd: now + 5 * DAY });
  await call(t, "devices.setStatus", { deviceId: retired.deviceId, status: "retired" });

  const i20 = await mk({ name: "I20" });
  await call(t, "insurance.create", { deviceId: i20.deviceId, insurer: "Intact", currency: "CAD", startDate: now - DAY, endDate: now + 20 * DAY });
  const i50 = await mk({ name: "I50" });
  await call(t, "insurance.create", { deviceId: i50.deviceId, insurer: "Aviva", currency: "CAD", startDate: now - DAY, endDate: now + 50 * DAY });
  const inone = await mk({ name: "Inone" });
  await call(t, "insurance.create", { deviceId: inone.deviceId, insurer: "Open", currency: "CAD", startDate: now - DAY });
  const icancelled = await mk({ name: "Icancelled" });
  const c = await call(t, "insurance.create", { deviceId: icancelled.deviceId, insurer: "X", currency: "CAD", startDate: now - DAY, endDate: now + 5 * DAY });
  await call(t, "insurance.setStatus", { insuranceId: c.insuranceId, status: "cancelled" });

  const p5 = await mk({ name: "P5" });
  await call(t, "connections.create", { deviceId: p5.deviceId, kind: "data_plan", provider: "Rogers", renewalDate: now + 5 * DAY });
  const p60 = await mk({ name: "P60" });
  await call(t, "connections.create", { deviceId: p60.deviceId, kind: "data_plan", provider: "Bell", renewalDate: now + 60 * DAY });
  const pwifi = await mk({ name: "Pwifi" });
  await call(t, "connections.create", { deviceId: pwifi.deviceId, kind: "wifi", provider: "Office", renewalDate: now + 5 * DAY });
  const pend = await mk({ name: "Pended" });
  const ended = await call(t, "connections.create", { deviceId: pend.deviceId, kind: "data_plan", provider: "Telus", renewalDate: now + 5 * DAY });
  await call(t, "connections.end", { connectionId: ended.connectionId, status: "cancelled" });

  const names = (xs: any[]) => xs.map((x) => x.name).sort();
  const r30 = await call(t, "reports.expiring", {});
  expect(names(r30.warranties)).toEqual(["W10"]);
  expect(names(r30.insurance)).toEqual(["I20"]);
  expect(names(r30.dataPlans)).toEqual(["P5"]);
  expect(r30.warranties[0]).toMatchObject({ deviceId: w10.deviceId, assetTag: w10.assetTag, label: "Warranty (Samsung Care)" });
  expect(r30.warranties[0].date).toBeGreaterThan(now);

  const r7 = await call(t, "reports.expiring", { withinDays: 7 });
  expect([r7.warranties, r7.insurance, r7.dataPlans].map((x) => x.length)).toEqual([0, 0, 1]);
  const r90 = await call(t, "reports.expiring", { withinDays: 90 });
  expect(names(r90.warranties)).toEqual(["W10", "W40"]);
  expect(names(r90.insurance)).toEqual(["I20", "I50"]);
  expect(names(r90.dataPlans)).toEqual(["P5", "P60"]);
});

test("reports.summary counts by status, type, purpose, location and missing insurance", async () => {
  const t = newT();
  const loc = await call(t, "locations.create", { name: "HQ", kind: "office" });
  const a = await call(t, "devices.create", newDevice({ locationId: loc.locationId, status: "deployed" }));
  await call(t, "devices.create", newDevice({ type: "phone", purpose: "staff" }));
  const gone = await call(t, "devices.create", newDevice());
  await call(t, "devices.setStatus", { deviceId: gone.deviceId, status: "retired" });
  await call(t, "insurance.create", { deviceId: a.deviceId, insurer: "Intact", currency: "CAD", startDate: 1 });

  const s = await call(t, "reports.summary", {});
  expect(s.byStatus).toEqual({ deployed: 1, in_stock: 1, retired: 1 });
  expect(s.byType).toEqual({ tablet: 1, phone: 1 });
  expect(s.byPurpose).toEqual({ passport_kiosk: 1, staff: 1 });
  expect(s.byLocation).toEqual(expect.arrayContaining([{ locationId: loc.locationId, name: "HQ", count: 1 }, { name: "No location", count: 1 }]));
  expect(s.withoutActiveInsurance).toBe(1);
});
