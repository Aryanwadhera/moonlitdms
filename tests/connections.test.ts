import { expect, test } from "vitest";
import { call, newDevice, newT, rpc } from "./helpers";

const ICCID = "8912230000123456789";

async function setup() {
  const t = newT();
  const a = await call(t, "devices.create", newDevice());
  const b = await call(t, "devices.create", newDevice());
  return { t, a: a.deviceId, b: b.deviceId };
}

test("ICCID is sealed, only the last 4 are returned, and reveal is audited", async () => {
  const { t, a } = await setup();
  const { connectionId } = await call(t, "connections.create", { deviceId: a, kind: "data_plan", provider: "Rogers", iccid: ICCID, phoneNumber: "+14165550100" });
  const d = await call(t, "devices.get", { deviceId: a });
  expect(d.connections[0]).toMatchObject({ iccidLast4: "6789", provider: "Rogers", status: "active" });
  expect(JSON.stringify(d)).not.toContain(ICCID);
  expect("iccid" in d.connections[0]).toBe(false);
  expect("iccidHash" in d.connections[0]).toBe(false);

  expect(await call(t, "connections.revealIccid", { connectionId })).toEqual({ iccid: ICCID });
  const log = await call(t, "audit.list", { deviceId: a });
  expect(log.items.map((e: any) => e.action)).toContain("connection.reveal");
  expect(JSON.stringify(log)).not.toContain(ICCID);
});

test("an ICCID can be active on only one connection", async () => {
  const { t, a, b } = await setup();
  const first = await call(t, "connections.create", { deviceId: a, kind: "data_plan", provider: "Rogers", iccid: ICCID });
  const dup = await rpc(t, "connections.create", { deviceId: b, kind: "data_plan", provider: "Rogers", iccid: `${ICCID.slice(0, 4)} ${ICCID.slice(4)}` });
  expect(dup.status).toBe(409);

  await call(t, "connections.end", { connectionId: first.connectionId, status: "cancelled" });
  const reused = await call(t, "connections.create", { deviceId: b, kind: "data_plan", provider: "Rogers", iccid: ICCID });
  // reactivating the old one now collides
  const back = await rpc(t, "connections.update", { connectionId: first.connectionId, patch: { status: "active" } });
  expect(back.status).toBe(409);
  expect(reused.connectionId).toBeTruthy();
});

test("update can replace or clear the ICCID, and checks uniqueness", async () => {
  const { t, a, b } = await setup();
  const c1 = await call(t, "connections.create", { deviceId: a, kind: "data_plan", provider: "Rogers", iccid: ICCID });
  await call(t, "connections.create", { deviceId: b, kind: "data_plan", provider: "Bell", iccid: "8912230000999999999" });
  expect((await rpc(t, "connections.update", { connectionId: c1.connectionId, patch: { iccid: "8912230000999999999" } })).status).toBe(409);
  await call(t, "connections.update", { connectionId: c1.connectionId, patch: { iccid: "8912230000111111111", renewalDate: 123 } });
  expect(await call(t, "connections.revealIccid", { connectionId: c1.connectionId })).toEqual({ iccid: "8912230000111111111" });
  await call(t, "connections.update", { connectionId: c1.connectionId, patch: { iccid: null } });
  expect((await rpc(t, "connections.revealIccid", { connectionId: c1.connectionId })).status).toBe(404);
  expect((await rpc(t, "connections.create", { deviceId: a, kind: "data_plan", provider: "X", iccid: "12ab" })).json.error.code).toBe("VALIDATION");
});

test("any key that looks like a password, PIN, PUK or secret is rejected with VALIDATION", async () => {
  const { t, a } = await setup();
  for (const key of ["password", "simPin", "PUK", "wifiPassphrase", "clientSecret", "pin"]) {
    const r = await rpc(t, "connections.create", { deviceId: a, kind: "wifi", provider: "Office", [key]: "hunter2" });
    expect(r.status, key).toBe(400);
    expect(r.json.error.code).toBe("VALIDATION");
    expect(JSON.stringify(r.json)).not.toContain("hunter2");
  }
  const created = await call(t, "connections.create", { deviceId: a, kind: "wifi", provider: "Office" });
  const nested = await rpc(t, "connections.update", { connectionId: created.connectionId, patch: { password: "x" } });
  expect(nested.json.error.code).toBe("VALIDATION");
  expect(nested.json.error.message).toContain("Passwords");
  // legitimate fields that merely contain "pass" elsewhere are not affected
  await call(t, "devices.linkPassport", { deviceId: a, passportStoreDeviceId: "psp_1" });
});

test("end sets status and endedAt", async () => {
  const { t, a } = await setup();
  const { connectionId } = await call(t, "connections.create", { deviceId: a, kind: "data_plan", provider: "Rogers" });
  await call(t, "connections.end", { connectionId, status: "suspended" });
  let c = (await call(t, "devices.get", { deviceId: a })).connections[0];
  expect(c.status).toBe("suspended");
  expect(c.endedAt).toBeUndefined();
  await call(t, "connections.end", { connectionId, status: "cancelled", endedAt: 1000 });
  c = (await call(t, "devices.get", { deviceId: a })).connections[0];
  expect(c).toMatchObject({ status: "cancelled", endedAt: 1000 });
});
