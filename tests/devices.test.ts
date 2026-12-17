import { expect, test } from "vitest";
import { call, newDevice, newT, rpc } from "./helpers";

test("asset tags run ML-0001, ML-0002, ...", async () => {
  const t = newT();
  const a = await call(t, "devices.create", newDevice());
  const b = await call(t, "devices.create", newDevice());
  expect(a.assetTag).toBe("ML-0001");
  expect(b.assetTag).toBe("ML-0002");
});

test("serial uniqueness ignores case and whitespace, and only counts non-retired devices", async () => {
  const t = newT();
  const a = await call(t, "devices.create", newDevice({ serial: "ab 123" }));
  const dup = await rpc(t, "devices.create", newDevice({ serial: " AB123 " }));
  expect(dup.status).toBe(409);
  expect(dup.json.error.message).toContain(a.assetTag);

  await call(t, "devices.setStatus", { deviceId: a.deviceId, status: "retired" });
  const again = await call(t, "devices.create", newDevice({ serial: "AB123" }));
  expect(again.assetTag).toBe("ML-0002");

  // un-retiring the first one now collides
  const back = await rpc(t, "devices.setStatus", { deviceId: a.deviceId, status: "in_stock" });
  expect(back.status).toBe(409);
});

test("IMEI uniqueness among non-retired devices", async () => {
  const t = newT();
  await call(t, "devices.create", newDevice({ imei: "356938035643809" }));
  const dup = await rpc(t, "devices.create", newDevice({ imei: "356938035643809" }));
  expect(dup.status).toBe(409);
  const upd = await call(t, "devices.create", newDevice({ imei: "490154203237518" }));
  const clash = await rpc(t, "devices.update", { deviceId: upd.deviceId, patch: { imei: "356938035643809" } });
  expect(clash.status).toBe(409);
});

test("create validates required text and lengths", async () => {
  const t = newT();
  expect((await rpc(t, "devices.create", newDevice({ name: "   " }))).json.error.code).toBe("VALIDATION");
  expect((await rpc(t, "devices.create", newDevice({ name: "x".repeat(201) }))).json.error.code).toBe("VALIDATION");
  expect((await rpc(t, "devices.create", newDevice({ notes: "x".repeat(5001) }))).json.error.code).toBe("VALIDATION");
  expect((await rpc(t, "devices.create", newDevice({ priceCents: 12.5 }))).json.error.code).toBe("VALIDATION");
  expect((await rpc(t, "devices.create", newDevice({ notes: "x".repeat(5000) }))).status).toBe(200);
});

test("update patches fields and null clears them", async () => {
  const t = newT();
  const { deviceId } = await call(t, "devices.create", newDevice({ make: "Samsung", notes: "hello" }));
  await call(t, "devices.update", { deviceId, patch: { model: "Tab A9", notes: null } });
  const d = await call(t, "devices.get", { deviceId });
  expect(d.model).toBe("Tab A9");
  expect(d.make).toBe("Samsung");
  expect("notes" in d).toBe(false);
  expect((await rpc(t, "devices.update", { deviceId, patch: {} })).json.error.code).toBe("VALIDATION");
});

test("setStatus retired sets retiredAt, and leaving retired clears it", async () => {
  const t = newT();
  const { deviceId } = await call(t, "devices.create", newDevice());
  await call(t, "devices.setStatus", { deviceId, status: "retired", note: "dropped" });
  expect((await call(t, "devices.get", { deviceId })).retiredAt).toBeTypeOf("number");
  await call(t, "devices.setStatus", { deviceId, status: "repair" });
  expect("retiredAt" in (await call(t, "devices.get", { deviceId }))).toBe(false);
});

test("Passport link is unique, and can be unlinked", async () => {
  const t = newT();
  const a = await call(t, "devices.create", newDevice());
  const b = await call(t, "devices.create", newDevice());
  await call(t, "devices.linkPassport", { deviceId: a.deviceId, passportStoreDeviceId: "psp_1", passportLabel: "Front desk" });
  expect((await call(t, "devices.get", { deviceId: a.deviceId })).passport).toMatchObject({ storeDeviceId: "psp_1", label: "Front desk" });
  const dup = await rpc(t, "devices.linkPassport", { deviceId: b.deviceId, passportStoreDeviceId: "psp_1" });
  expect(dup.status).toBe(409);
  await call(t, "devices.unlinkPassport", { deviceId: a.deviceId });
  expect((await call(t, "devices.get", { deviceId: a.deviceId })).passport).toBeUndefined();
  await call(t, "devices.linkPassport", { deviceId: b.deviceId, passportStoreDeviceId: "psp_1" });
});

test("list filters, searches (including phone numbers), hides retired and paginates", async () => {
  const t = newT();
  const loc = await call(t, "locations.create", { name: "HQ", kind: "office" });
  const ids = [];
  for (let i = 0; i < 5; i++) {
    ids.push(await call(t, "devices.create", newDevice({ name: `Kiosk ${i}`, serial: `SER-${i}`, locationId: i < 2 ? loc.locationId : undefined })));
  }
  await call(t, "connections.create", { deviceId: ids[3].deviceId, kind: "data_plan", provider: "Rogers", phoneNumber: "+1 (416) 555-0199" });
  await call(t, "devices.setStatus", { deviceId: ids[4].deviceId, status: "retired" });

  const all = await call(t, "devices.list", {});
  expect(all.items).toHaveLength(4);
  expect((await call(t, "devices.list", { includeRetired: true })).items).toHaveLength(5);
  expect((await call(t, "devices.list", { locationId: loc.locationId })).items).toHaveLength(2);
  expect((await call(t, "devices.list", { search: "ser-2" })).items.map((d: any) => d.name)).toEqual(["Kiosk 2"]);
  expect((await call(t, "devices.list", { search: ids[1].assetTag.toLowerCase() })).items).toHaveLength(1);
  const phone = await call(t, "devices.list", { search: "416555" });
  expect(phone.items.map((d: any) => d.name)).toEqual(["Kiosk 3"]);
  expect(phone.items[0].dataPlan).toMatchObject({ provider: "Rogers", status: "active" });

  const p1 = await call(t, "devices.list", { limit: 3 });
  expect(p1.items).toHaveLength(3);
  expect(p1.cursor).toBeTypeOf("string");
  const p2 = await call(t, "devices.list", { limit: 3, cursor: p1.cursor });
  expect(p2.items).toHaveLength(1);
  expect(p2.cursor).toBeUndefined();
});

test("get returns the documented shape and includes an MDM snapshot when one exists", async () => {
  const t = newT();
  const { deviceId } = await call(t, "devices.create", newDevice());
  await t.run(async (ctx) => {
    await ctx.db.insert("mdmSnapshots", {
      deviceId: deviceId as any,
      provider: "fake",
      providerDeviceName: "enterprises/x/devices/1",
      batteryPct: 80,
      policyCompliant: true,
      syncedAt: Date.now(),
    });
  });
  const d = await call(t, "devices.get", { deviceId });
  expect(d).toMatchObject({ insurance: [], claims: [], connections: [], files: [] });
  expect(d.mdm).toMatchObject({ batteryPct: 80, policyCompliant: true });
  expect("serialNorm" in d).toBe(false);
  const list = await call(t, "devices.list", {});
  expect(list.items[0].mdm).toMatchObject({ batteryPct: 80 });
});

test("importCsv: dry run validates only, real run creates and reports row errors", async () => {
  const t = newT();
  await call(t, "devices.create", newDevice({ serial: "EXISTING" }));
  const rows = [
    newDevice({ serial: "NEW-1" }),
    newDevice({ serial: "existing" }), // conflicts with DB
    newDevice({ serial: "NEW-1" }), // conflicts within the import
    newDevice({ serial: "NEW-2" }),
  ];
  const dry = await call(t, "devices.importCsv", { rows, dryRun: true });
  expect(dry.created).toBe(2);
  expect(dry.errors.map((e: any) => [e.row, e.code])).toEqual([[2, "CONFLICT"], [3, "CONFLICT"]]); // 1-based rows
  expect((await call(t, "devices.list", {})).items).toHaveLength(1);

  const real = await call(t, "devices.importCsv", { rows, dryRun: false });
  expect(real.created).toBe(2);
  expect((await call(t, "devices.list", {})).items).toHaveLength(3);

  const tooMany = await rpc(t, "devices.importCsv", { rows: Array.from({ length: 501 }, () => newDevice()), dryRun: true });
  expect(tooMany.status).toBe(400);
});

test("locations: list with deviceCount, update, archive conflict", async () => {
  const t = newT();
  const loc = await call(t, "locations.create", { name: "Store 1", kind: "passport_store", passportBusinessId: "biz_1" });
  const dev = await call(t, "devices.create", newDevice({ locationId: loc.locationId }));
  expect((await call(t, "locations.list", {})).items[0]).toMatchObject({ name: "Store 1", deviceCount: 1 });

  await call(t, "locations.update", { locationId: loc.locationId, patch: { name: "Store One", passportBusinessId: null } });
  const item = (await call(t, "locations.list", {})).items[0];
  expect(item.name).toBe("Store One");
  expect("passportBusinessId" in item).toBe(false);

  const blocked = await rpc(t, "locations.archive", { locationId: loc.locationId });
  expect(blocked.status).toBe(409);
  await call(t, "devices.setStatus", { deviceId: dev.deviceId, status: "retired" });
  await call(t, "locations.archive", { locationId: loc.locationId });
  expect((await call(t, "locations.list", {})).items).toHaveLength(0);
  expect((await call(t, "locations.list", { includeArchived: true })).items).toHaveLength(1);
  // archived locations cannot receive devices
  expect((await rpc(t, "devices.create", newDevice({ locationId: loc.locationId }))).status).toBe(404);
});

test("reactivating a retired device re-checks Passport id and MDM name too", async () => {
  const t = newT();
  const a = await call(t, "devices.create", newDevice());
  await call(t, "devices.linkPassport", { deviceId: a.deviceId, passportStoreDeviceId: "pp_1" });
  await t.run((ctx) => ctx.db.patch(a.deviceId, { mdmDeviceName: "enterprises/x/devices/1" }));
  await call(t, "devices.setStatus", { deviceId: a.deviceId, status: "retired" });
  const b = await call(t, "devices.create", newDevice());
  await call(t, "devices.linkPassport", { deviceId: b.deviceId, passportStoreDeviceId: "pp_1" });
  expect((await rpc(t, "devices.setStatus", { deviceId: a.deviceId, status: "in_stock" })).json.error.code).toBe("CONFLICT");
  expect((await rpc(t, "devices.update", { deviceId: a.deviceId, patch: { status: "in_stock" } })).json.error.code).toBe("CONFLICT");
  await call(t, "devices.unlinkPassport", { deviceId: b.deviceId });
  await t.run((ctx) => ctx.db.patch(b.deviceId, { mdmDeviceName: "enterprises/x/devices/1" }));
  expect((await rpc(t, "devices.setStatus", { deviceId: a.deviceId, status: "in_stock" })).json.error.code).toBe("CONFLICT");
});

test("setStatus stores the trimmed note in the audit meta", async () => {
  const t = newT();
  const { deviceId } = await call(t, "devices.create", newDevice());
  await call(t, "devices.setStatus", { deviceId, status: "repair", note: "  cracked screen  " });
  const meta = await t.run(async (ctx) => (await ctx.db.query("auditLog").collect()).find((r: any) => r.action === "device.setStatus")!.meta);
  expect(meta).toMatchObject({ from: "in_stock", to: "repair", note: "cracked screen" });
});

test("IMEI is normalized to digits on create, update and import, and duplicates are caught across formats", async () => {
  const t = newT();
  const a = await call(t, "devices.create", newDevice({ imei: "35-123456-789012-3", imei2: "35 123456 789012 4" }));
  const d = await call(t, "devices.get", { deviceId: a.deviceId });
  expect(d).toMatchObject({ imei: "351234567890123", imei2: "351234567890124" });
  expect((await rpc(t, "devices.create", newDevice({ imei: "351234567890123" }))).json.error.code).toBe("CONFLICT");
  await call(t, "devices.update", { deviceId: a.deviceId, patch: { imei: "35.123456.789012.5" } });
  expect((await call(t, "devices.get", { deviceId: a.deviceId })).imei).toBe("351234567890125");
  const imp = await call(t, "devices.importCsv", { rows: [newDevice({ imei: "35-123456-789012-5" })], dryRun: true });
  expect(imp.errors[0]).toMatchObject({ row: 1, code: "CONFLICT" });
  expect((await rpc(t, "devices.create", newDevice({ imei: "abc" }))).json.error.code).toBe("VALIDATION");
});

test("list and summary fail loudly instead of dropping rows past the scan cap", async () => {
  const t = newT();
  await t.run(async (ctx) => {
    for (let i = 0; i < 2001; i++) {
      await ctx.db.insert("devices", {
        assetTag: `ML-${i}`, name: "n", type: "tablet", serial: `S${i}`, serialNorm: `S${i}`, status: "in_stock", purpose: "passport_kiosk",
        createdAt: 1, createdBySub: "s", updatedAt: 1,
      } as any);
    }
  });
  const r = await rpc(t, "devices.list", {});
  expect(r.status).toBe(500);
  const s = await rpc(t, "devices.list", { status: "in_stock", search: "x" });
  expect(s.status).toBe(500);
  expect((await rpc(t, "reports.summary", {})).status).toBe(200); // 5000 cap not reached
});
