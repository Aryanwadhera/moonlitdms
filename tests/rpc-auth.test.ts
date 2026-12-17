import { expect, test } from "vitest";
import { call, generateOtherKey, newT, rpc } from "./helpers";

test("health needs no auth and holds no data", async () => {
  const t = newT();
  const res = await t.fetch("/api/v1/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, version: "1", mdmProvider: "fake" });
});

test("a valid token works, with no-store and no CORS headers", async () => {
  const t = newT();
  const r = await rpc(t, "locations.list", {});
  expect(r.status).toBe(200);
  expect(r.json).toEqual({ ok: true, data: { items: [] } });
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(r.headers.get("access-control-allow-origin")).toBeNull();
});

test("owner role is accepted too", async () => {
  const t = newT();
  expect((await rpc(t, "locations.list", {}, { role: "staff_owner" })).status).toBe(200);
});

test("missing token is 401", async () => {
  const t = newT();
  const r = await rpc(t, "locations.list", {}, { noAuth: true });
  expect(r.status).toBe(401);
  expect(r.json.error.code).toBe("UNAUTHENTICATED");
});

test("wrong audience and wrong issuer are 401", async () => {
  const t = newT();
  expect((await rpc(t, "locations.list", {}, { aud: "someone-else" })).status).toBe(401);
  expect((await rpc(t, "locations.list", {}, { iss: "evil" })).status).toBe(401);
});

test("expired token is 401, but 30s of clock skew is tolerated", async () => {
  const t = newT();
  const now = Math.floor(Date.now() / 1000);
  expect((await rpc(t, "locations.list", {}, { iat: now - 120 })).status).toBe(401);
  expect((await rpc(t, "locations.list", {}, { iat: now - 75 })).status).toBe(200); // exp 15s ago
});

test("exp - iat greater than 60s is 401", async () => {
  const t = newT();
  expect((await rpc(t, "locations.list", {}, { ttl: 61 })).status).toBe(401);
  expect((await rpc(t, "locations.list", {}, { ttl: 60 })).status).toBe(200);
});

test("a replayed jti is 401", async () => {
  const t = newT();
  expect((await rpc(t, "locations.list", {}, { jti: "same-jti" })).status).toBe(200);
  const again = await rpc(t, "locations.list", {}, { jti: "same-jti" });
  expect(again.status).toBe(401);
  expect(again.json.error.code).toBe("UNAUTHENTICATED");
});

test("a tampered body (bh mismatch) is 401", async () => {
  const t = newT();
  const r = await rpc(t, "locations.list", {}, { bodyOverride: JSON.stringify({ op: "locations.list", args: { includeArchived: true } }) });
  expect(r.status).toBe(401);
});

test("a wrong signature is 401", async () => {
  const t = newT();
  expect((await rpc(t, "locations.list", {}, { key: await generateOtherKey() })).status).toBe(401);
});

test("a non-admin role is 403", async () => {
  const t = newT();
  for (const role of ["staff_member", "customer", ""]) {
    const r = await rpc(t, "locations.list", {}, { role });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("FORBIDDEN");
  }
});

test("unknown op is 400 BAD_REQUEST", async () => {
  const t = newT();
  const r = await rpc(t, "devices.explode", {});
  expect(r.status).toBe(400);
  expect(r.json.error.code).toBe("BAD_REQUEST");
  expect((await rpc(t, "constructor", {})).status).toBe(400);
});

test("invalid arguments are 400 VALIDATION and do not leak details", async () => {
  const t = newT();
  const r = await rpc(t, "devices.create", { name: "x", bogus: 1 });
  expect(r.status).toBe(400);
  expect(r.json.error.code).toBe("VALIDATION");
});

test("ConvexError codes map to HTTP statuses", async () => {
  const t = newT();
  const r = await rpc(t, "devices.get", { deviceId: "kd7000000000000000000000000000ab" });
  expect([400, 404]).toContain(r.status);
  const device = await call(t, "devices.create", { name: "a", type: "tablet", serial: "S1", purpose: "other" });
  const dup = await rpc(t, "devices.create", { name: "b", type: "tablet", serial: "s 1", purpose: "other" });
  expect(dup.status).toBe(409);
  expect(dup.json.error.code).toBe("CONFLICT");
  expect(device.assetTag).toBe("ML-0001");
});

test("a missing public key fails closed with 500", async () => {
  const t = newT();
  const saved = process.env.MYMOONLIT_PUBLIC_JWK;
  delete process.env.MYMOONLIT_PUBLIC_JWK;
  try {
    const r = await rpc(t, "locations.list", {});
    expect(r.status).toBe(500);
    expect(r.json.error.code).toBe("INTERNAL");
  } finally {
    process.env.MYMOONLIT_PUBLIC_JWK = saved;
  }
});

test("a JWKS is searched by kid", async () => {
  const t = newT();
  const saved = process.env.MYMOONLIT_PUBLIC_JWK!;
  const other = JSON.stringify({ ...JSON.parse(saved), kid: "other" });
  process.env.MYMOONLIT_PUBLIC_JWK = JSON.stringify({ keys: [JSON.parse(other), JSON.parse(saved)] });
  try {
    expect((await rpc(t, "locations.list", {})).status).toBe(200);
    process.env.MYMOONLIT_PUBLIC_JWK = JSON.stringify({ keys: [JSON.parse(other)] });
    expect((await rpc(t, "locations.list", {})).status).toBe(401);
  } finally {
    process.env.MYMOONLIT_PUBLIC_JWK = saved;
  }
});
