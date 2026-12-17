import { expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import { b64decode, b64encode, decryptBytes, encryptBytes, hmacHex, last4, open, seal } from "../convex/lib/crypto";
import { call, DAY, newDevice, newT, rpc, type T } from "./helpers";

const bytes = (s: string) => new TextEncoder().encode(s);
const pathOf = (url: string) => {
  const u = new URL(url);
  return u.pathname + u.search;
};

async function setup() {
  const t = newT();
  const { deviceId } = await call(t, "devices.create", newDevice());
  return { t, deviceId };
}

const upload = (t: T, url: string, body: Uint8Array | string, contentType: string) =>
  t.fetch(pathOf(url), { method: "POST", headers: { "content-type": contentType }, body: body as BodyInit });

async function ticketFor(t: T, deviceId: string, over: Record<string, unknown> = {}) {
  return call(t, "files.createUploadTicket", {
    deviceId,
    ownerType: "device",
    ownerId: deviceId,
    kind: "receipt",
    fileName: "receipt.pdf",
    mime: "application/pdf",
    size: 11,
    ...over,
  });
}

test("upload then download round trip: encrypted at rest, decrypted on download", async () => {
  const { t, deviceId } = await setup();
  const { uploadUrl } = await ticketFor(t, deviceId);
  const up = await upload(t, uploadUrl, "hello world", "application/pdf");
  expect(up.status).toBe(200);
  const { fileId } = await up.json();

  // the stored blob is ciphertext
  await t.run(async (ctx) => {
    const row = (await ctx.db.query("deviceFiles").collect())[0];
    expect(row).toMatchObject({ size: 11, mime: "application/pdf", keyVersion: 1, uploadedBySub: "sub_admin" });
    const blob = await ctx.storage.get(row.storageId);
    const stored = new Uint8Array(await blob!.arrayBuffer());
    expect(new TextDecoder().decode(stored)).not.toContain("hello");
    expect(stored.length).toBe(11 + 16);
  });

  const files = (await call(t, "devices.get", { deviceId })).files;
  expect(files).toHaveLength(1);
  expect(files[0]).toMatchObject({ _id: fileId, fileName: "receipt.pdf", size: 11 });
  expect("storageId" in files[0]).toBe(false);

  const { url, expiresAt } = await call(t, "files.createDownloadTicket", { fileId, disposition: "inline" });
  expect(expiresAt - Date.now()).toBeLessThanOrEqual(60_000);
  const down = await t.fetch(pathOf(url));
  expect(down.status).toBe(200);
  expect(await down.text()).toBe("hello world");
  expect(down.headers.get("content-type")).toBe("application/pdf");
  expect(down.headers.get("content-disposition")).toContain("inline");
  expect(down.headers.get("content-disposition")).toContain("receipt.pdf");
  expect(down.headers.get("cache-control")).toBe("no-store");
  expect(down.headers.get("x-content-type-options")).toBe("nosniff");
  expect(down.headers.get("access-control-allow-origin")).toBe("https://my.moonlit.test");

  const actions = (await call(t, "audit.list", { deviceId })).items.map((e: any) => e.action);
  expect(actions).toEqual(expect.arrayContaining(["file.upload", "file.download"]));
});

test("upload tickets are single use", async () => {
  const { t, deviceId } = await setup();
  const { uploadUrl } = await ticketFor(t, deviceId);
  expect((await upload(t, uploadUrl, "hello world", "application/pdf")).status).toBe(200);
  const again = await upload(t, uploadUrl, "hello world", "application/pdf");
  expect(again.status).toBe(401);
  expect((await call(t, "devices.get", { deviceId })).files).toHaveLength(1);
});

test("download tickets are single use, and a garbage or tampered ticket is 401", async () => {
  const { t, deviceId } = await setup();
  const { uploadUrl } = await ticketFor(t, deviceId);
  const { fileId } = await (await upload(t, uploadUrl, "hello world", "application/pdf")).json();
  const { url } = await call(t, "files.createDownloadTicket", { fileId });
  expect((await t.fetch(pathOf(url))).status).toBe(200);
  expect((await t.fetch(pathOf(url))).status).toBe(401);
  expect((await t.fetch("/files/download?t=garbage")).status).toBe(401);
  const { url: url2 } = await call(t, "files.createDownloadTicket", { fileId });
  expect((await t.fetch(pathOf(url2).slice(0, -3) + "abc")).status).toBe(401);
  // an upload ticket cannot be used to download
  const up2 = await ticketFor(t, deviceId);
  expect((await t.fetch(pathOf(up2.uploadUrl).replace("/upload", "/download"))).status).toBe(401);
});

test("an expired ticket is rejected", async () => {
  const { t, deviceId } = await setup();
  const { uploadUrl } = await ticketFor(t, deviceId);
  await t.run(async (ctx) => {
    for (const row of await ctx.db.query("fileTickets").collect()) await ctx.db.patch(row._id, { expiresAt: Date.now() - 1 });
  });
  expect((await upload(t, uploadUrl, "hello world", "application/pdf")).status).toBe(401);
});

test("mime not on the allowlist and oversize files are rejected when the ticket is requested", async () => {
  const { t, deviceId } = await setup();
  for (const mime of ["application/x-msdownload", "text/html", "image/svg+xml"]) {
    expect((await rpc(t, "files.createUploadTicket", { deviceId, ownerType: "device", ownerId: deviceId, kind: "other", fileName: "x", mime, size: 10 })).json.error.code).toBe("VALIDATION");
  }
  const big = await rpc(t, "files.createUploadTicket", { deviceId, ownerType: "device", ownerId: deviceId, kind: "other", fileName: "x.pdf", mime: "application/pdf", size: 15 * 1024 * 1024 + 1 });
  expect(big.json.error.code).toBe("VALIDATION");
  const zero = await rpc(t, "files.createUploadTicket", { deviceId, ownerType: "device", ownerId: deviceId, kind: "other", fileName: "x.pdf", mime: "application/pdf", size: 0 });
  expect(zero.json.error.code).toBe("VALIDATION");
  expect((await ticketFor(t, deviceId, { size: 15 * 1024 * 1024 })).uploadUrl).toBeTruthy();
});

test("uploading a different content type or size than the ticket is rejected and stores nothing", async () => {
  const { t, deviceId } = await setup();
  let { uploadUrl } = await ticketFor(t, deviceId);
  expect((await upload(t, uploadUrl, "hello world", "image/png")).status).toBe(400);
  ({ uploadUrl } = await ticketFor(t, deviceId));
  expect((await upload(t, uploadUrl, "too long for the ticket", "application/pdf")).status).toBe(400);
  expect((await call(t, "devices.get", { deviceId })).files).toHaveLength(0);
  await t.run(async (ctx) => {
    expect(await ctx.db.query("deviceFiles").collect()).toHaveLength(0);
  });
});

test("the owner must exist and belong to the same device", async () => {
  const { t, deviceId } = await setup();
  const other = await call(t, "devices.create", newDevice());
  const ins = await call(t, "insurance.create", { deviceId: other.deviceId, insurer: "Intact", currency: "CAD", startDate: Date.now() });
  const conn = await call(t, "connections.create", { deviceId: other.deviceId, kind: "data_plan", provider: "Rogers" });

  const bad = (over: Record<string, unknown>) => rpc(t, "files.createUploadTicket", { deviceId, ownerType: "device", ownerId: deviceId, kind: "receipt", fileName: "a.pdf", mime: "application/pdf", size: 5, ...over });
  expect((await bad({ ownerId: other.deviceId })).json.error.code).toBe("VALIDATION");
  expect((await bad({ ownerType: "insurance", ownerId: ins.insuranceId })).json.error.code).toBe("VALIDATION");
  expect((await bad({ ownerType: "connection", ownerId: conn.connectionId })).json.error.code).toBe("VALIDATION");
  expect((await bad({ ownerType: "claim", ownerId: "nonsense" })).json.error.code).toBe("VALIDATION");
  // the same owners are fine on their own device
  const ok = await call(t, "files.createUploadTicket", { deviceId: other.deviceId, ownerType: "insurance", ownerId: ins.insuranceId, kind: "policy_document", fileName: "p.pdf", mime: "application/pdf", size: 5 });
  expect(ok.uploadUrl).toContain("/files/upload?t=");
});

test("delete is soft, hides the file, blocks downloads, and the cron purges it after 30 days", async () => {
  const { t, deviceId } = await setup();
  const { uploadUrl } = await ticketFor(t, deviceId);
  const { fileId } = await (await upload(t, uploadUrl, "hello world", "application/pdf")).json();
  const { url } = await call(t, "files.createDownloadTicket", { fileId });

  await call(t, "files.delete", { fileId });
  expect((await call(t, "devices.get", { deviceId })).files).toHaveLength(0);
  expect((await t.fetch(pathOf(url))).status).toBe(404);
  expect((await rpc(t, "files.createDownloadTicket", { fileId })).status).toBe(404);
  expect((await rpc(t, "files.delete", { fileId })).status).toBe(404);

  expect(await t.mutation(internal.crons.purgeDeletedFiles, {})).toEqual({ purged: 0 });
  await t.run(async (ctx) => ctx.db.patch(fileId, { deletedAt: Date.now() - 31 * DAY }));
  expect(await t.mutation(internal.crons.purgeDeletedFiles, {})).toEqual({ purged: 1 });
  await t.run(async (ctx) => {
    expect(await ctx.db.query("deviceFiles").collect()).toHaveLength(0);
  });
  const log = (await call(t, "audit.list", { deviceId })).items;
  expect(log[0]).toMatchObject({ action: "file.purge", actorSub: "system" });
});

test("hourly cleanup removes expired nonces and tickets only", async () => {
  const { t, deviceId } = await setup();
  await ticketFor(t, deviceId);
  await t.run(async (ctx) => {
    await ctx.db.insert("requestNonces", { jti: "old", expiresAt: Date.now() - 1000 });
  });
  const res = await t.mutation(internal.crons.cleanupExpired, {});
  expect(res.nonces).toBe(1);
  expect(res.tickets).toBe(0);
  await t.run(async (ctx) => {
    expect((await ctx.db.query("requestNonces").collect()).map((n) => n.jti)).not.toContain("old");
    expect(await ctx.db.query("fileTickets").collect()).toHaveLength(1);
  });
});

test("CORS: preflight and headers only on the file routes, restricted to MYMOONLIT_ORIGIN", async () => {
  const t = newT();
  for (const path of ["/files/upload", "/files/download"]) {
    const res = await t.fetch(path, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://my.moonlit.test");
  }
  const rpcPreflight = await t.fetch("/api/v1/rpc", { method: "OPTIONS" });
  expect(rpcPreflight.headers.get("access-control-allow-origin")).toBeNull();
});



// ---- lib/crypto ----
{
  test("seal/open round trip, fresh iv each time, tampering fails", async () => {
    const a = await seal("POL-123");
    const b = await seal("POL-123");
    expect(a.iv).not.toBe(b.iv);
    expect(a.ct).not.toContain("POL");
    expect(await open(a)).toBe("POL-123");
    const bad = { ...a, ct: b64encode(Uint8Array.from(b64decode(a.ct), (x, i) => (i === 0 ? x ^ 1 : x))) };
    await expect(open(bad)).rejects.toBeTruthy();
    expect(last4("ABCDEFGH")).toBe("EFGH");
  });

  test("file bytes round trip", async () => {
    const data = crypto.getRandomValues(new Uint8Array(5000));
    const enc = await encryptBytes(data);
    expect(enc.data.length).toBe(5016);
    expect(await decryptBytes(enc.keyVersion, enc.iv, enc.data)).toEqual(data);
  });

  test("hmacHex is deterministic and keyed", async () => {
    expect(await hmacHex("8912")).toBe(await hmacHex("8912"));
    expect(await hmacHex("8912")).not.toBe(await hmacHex("8913"));
    expect(await hmacHex("8912")).toMatch(/^[0-9a-f]{64}$/);
  });

  test("hmacHex uses its own key (not rotated with FIELDS) and fails closed on a bad length", async () => {
    const before = await hmacHex("8912");
    const fields = process.env.DMS_FIELDS_KEY;
    process.env.DMS_FIELDS_KEY = b64encode(crypto.getRandomValues(new Uint8Array(32)));
    try {
      expect(await hmacHex("8912")).toBe(before);
    } finally {
      process.env.DMS_FIELDS_KEY = fields;
    }
    const key = process.env.DMS_ICCID_HMAC_KEY!;
    process.env.DMS_ICCID_HMAC_KEY = b64encode(new Uint8Array(16));
    try {
      await expect(hmacHex("x")).rejects.toMatchObject({ data: { code: "INTERNAL" } });
    } finally {
      process.env.DMS_ICCID_HMAC_KEY = key;
    }
  });

  test("a missing key fails closed, and old key versions can still be read after rotation", async () => {
    const oldKey = process.env.DMS_FIELDS_KEY!;
    const sealed = await seal("secret-value");

    delete process.env.DMS_FIELDS_KEY;
    await expect(seal("x")).rejects.toMatchObject({ data: { code: "INTERNAL" } });
    process.env.DMS_FIELDS_KEY = oldKey;
    const hk = process.env.DMS_ICCID_HMAC_KEY;
    delete process.env.DMS_ICCID_HMAC_KEY;
    await expect(hmacHex("x")).rejects.toMatchObject({ data: { code: "INTERNAL" } });
    process.env.DMS_ICCID_HMAC_KEY = hk;

    // rotate: new current key at version 2, old key kept as _V1
    process.env.DMS_KEY_VERSION = "2";
    process.env.DMS_FIELDS_KEY = b64encode(crypto.getRandomValues(new Uint8Array(32)));
    process.env.DMS_FIELDS_KEY_V1 = oldKey;
    try {
      expect(await open(sealed)).toBe("secret-value");
      expect((await seal("new")).v).toBe(2);
    } finally {
      process.env.DMS_KEY_VERSION = "1";
      process.env.DMS_FIELDS_KEY = oldKey;
      delete process.env.DMS_FIELDS_KEY_V1;
    }

    const badKey = process.env.DMS_FILES_KEY!;
    process.env.DMS_FILES_KEY = "c2hvcnQ="; // not 32 bytes
    await expect(encryptBytes(bytes("x"))).rejects.toMatchObject({ data: { code: "INTERNAL" } });
    process.env.DMS_FILES_KEY = badKey;
  });
}

test("a bad content-type or size does not spend the ticket; a good retry works; the ticket is then single use", async () => {
  const { t, deviceId } = await setup();
  const { uploadUrl } = await ticketFor(t, deviceId);
  expect((await upload(t, uploadUrl, "hello world", "image/png")).status).toBe(400);
  expect((await upload(t, uploadUrl, "short", "application/pdf")).status).toBe(400);
  expect((await upload(t, uploadUrl, "hello world", "application/pdf")).status).toBe(200);
  expect((await upload(t, uploadUrl, "hello world", "application/pdf")).status).toBe(401);
});

test("fileName: up to 1000 chars accepted, stored at 200 keeping the extension; over 1000 refused", async () => {
  const { t, deviceId } = await setup();
  const { uploadUrl } = await ticketFor(t, deviceId, { fileName: "a".repeat(900) + ".pdf" });
  const up = await upload(t, uploadUrl, "hello world", "application/pdf");
  expect(up.status).toBe(200);
  const name = await t.run(async (ctx) => (await ctx.db.query("deviceFiles").collect())[0].fileName);
  expect(name).toHaveLength(200);
  expect(name.endsWith(".pdf")).toBe(true);
  const r = await rpc(t, "files.createUploadTicket", {
    deviceId, ownerType: "device", ownerId: deviceId, kind: "receipt", fileName: "a".repeat(1001), mime: "application/pdf", size: 11,
  });
  expect(r.json.error.code).toBe("VALIDATION");
});
