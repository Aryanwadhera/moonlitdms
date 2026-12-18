import { beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { sha256Hex, toHex } from "../convex/lib/crypto";
import { Sha256 } from "../convex/lib/sha256";
import { agentCall, enrolledAgent, newDeviceKey } from "./agentHelpers";
import { call } from "./helpers";
import { admin, dump, mkAgentDevice, other, setup, type T } from "./mdmSetup";

let t: T;
beforeEach(() => {
  t = setup();
});

const hex = (b: number) => toHex(new Uint8Array(32).fill(b));
const CERT_A = hex(0xaa);
const CERT_B = hex(0xbb);
const apk = (n = 2048, seed = 1) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 255;
  b.set([0x50, 0x4b, 3, 4], 0);
  return b;
};

type Up = { pkg?: string; vc?: number; bytes?: Uint8Array; declared?: string; cert?: string; isAgent?: boolean; actor?: any };
async function upload(o: Up = {}) {
  const bytes = o.bytes ?? apk(2048, o.vc ?? 1);
  const actor = o.actor ?? admin;
  const u: any = await t.mutation(internal.agent.catalog.createUpload, {
    actor,
    args: {
      packageName: o.pkg ?? "co.passportos.counter",
      versionCode: o.vc ?? 1,
      versionName: `v${o.vc ?? 1}`,
      sha256: o.declared ?? (await sha256Hex(bytes)),
      signingCertSha256: o.cert ?? CERT_A,
      isAgent: o.isAgent,
    },
  });
  const storageId = await t.run((ctx) => ctx.storage.store(new Blob([bytes as BlobPart])));
  const fin = () => t.action(internal.agent.catalogNode.finalize, { actor, args: { uploadId: u.uploadId, storageId } });
  return { u, storageId, fin };
}
const exists = (storageId: any) => t.run(async (ctx) => (await ctx.storage.get(storageId)) !== null);
const approvePublish = async (commandId: any, pkg: string) => t.mutation(internal.mdm.commands.approve, { actor: other, args: { commandId, phrase: pkg } });

const apps = () => t.run((ctx) => ctx.db.query("agentApps").collect()) as Promise<any[]>;

describe("streaming sha-256", () => {
  it("matches WebCrypto for known vectors and odd chunk sizes", async () => {
    expect(new Sha256().digestHex()).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(new Sha256().update(new TextEncoder().encode("abc")).digestHex()).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const data = new Uint8Array(100_003).map((_, i) => (i * 7 + 3) & 255);
    const want = await sha256Hex(data);
    for (const step of [1, 63, 64, 65, 1000, 99_999]) {
      const h = new Sha256();
      for (let i = 0; i < data.length; i += step) h.update(data.subarray(i, i + step));
      expect(h.digestHex()).toBe(want);
    }
  });
});

describe("catalog finalize", () => {
  it("a new package waits for destructive approval, then goes live; later versions are standard", async () => {
    const first = await upload({ vc: 1 });
    const r: any = await first.fin();
    expect(r.status).toBe("pending_approval");
    expect(r.approvalDeadline).toBeGreaterThan(Date.now());
    const c: any = await t.run((ctx) => ctx.db.get(r.commandId));
    expect(c).toMatchObject({ type: "catalog_publish", tier: "destructive", status: "awaiting_approval", targetKey: "co.passportos.counter" });
    await expect(t.mutation(internal.mdm.commands.approve, { actor: admin, args: { commandId: r.commandId, phrase: "co.passportos.counter" } })).rejects.toThrow(/different admin/);
    await expect(approvePublish(r.commandId, "wrong")).rejects.toThrow(/Type .*co.passportos.counter.* to approve/);
    await approvePublish(r.commandId, "co.passportos.counter");
    const list: any = await t.query(internal.agent.catalog.list, { actor: admin, args: {} });
    expect(list.items).toHaveLength(1);
    expect(list.items[0].versions[0]).toMatchObject({ versionCode: 1, status: "active", channel: "test", sha256: await sha256Hex(apk(2048, 1)) });
    expect(JSON.stringify(list)).not.toContain("storageId");

    const second = await (await upload({ vc: 2 })).fin();
    expect(second.status).toBe("active"); // same package and cert: standard, no approval
    expect(second.commandId).toBeUndefined();
    await t.mutation(internal.agent.catalog.setRelease, { actor: admin, args: { appId: second.appId, versionCode: 1, channel: "stable" } });
    await t.mutation(internal.agent.catalog.setRelease, { actor: admin, args: { appId: second.appId, versionCode: 2, channel: "stable" } });
    const after: any = await t.query(internal.agent.catalog.list, { actor: admin, args: {} });
    expect(after.items[0].versions.map((v: any) => [v.versionCode, v.channel])).toEqual([[2, "stable"], [1, "test"]]);
  });

  it("rejects a SHA-256 mismatch and deletes the blob", async () => {
    await (await upload({ vc: 1 })).fin().then((r: any) => approvePublish(r.commandId, "co.passportos.counter"));
    const bad = await upload({ vc: 2, declared: "0".repeat(64) });
    await expect(bad.fin()).rejects.toThrow(/does not match/);
    expect(await exists(bad.storageId)).toBe(false);
    // the upload is spent; the catalog has no version 2
    const list: any = await t.query(internal.agent.catalog.list, { actor: admin, args: {} });
    expect(list.items[0].versions.map((v: any) => v.versionCode)).toEqual([1]);
  });

  it("rejects a file that is not an APK", async () => {
    const x = await upload({ bytes: new Uint8Array([1, 2, 3, 4, 5, 6]) });
    await expect(x.fin()).rejects.toThrow(/not an APK/);
    expect(await exists(x.storageId)).toBe(false);
  });

  it("enforces signing-cert continuity: a changed cert on a normal package is refused", async () => {
    const r: any = await (await upload({ vc: 1 })).fin();
    await approvePublish(r.commandId, "co.passportos.counter");
    const bad = await upload({ vc: 2, cert: CERT_B });
    await expect(bad.fin()).rejects.toThrow(/signing certificate differs/);
    expect(await exists(bad.storageId)).toBe(false);
  });

  it("an agent signing-cert change is destructive, and rejecting it drops the blob", async () => {
    const r1: any = await (await upload({ pkg: "company.moonlit.agent", vc: 1 })).fin();
    expect(r1.status).toBe("pending_approval"); // the first agent upload is a new package too
    await approvePublish(r1.commandId, "company.moonlit.agent");
    const same = await (await upload({ pkg: "company.moonlit.agent", vc: 2 })).fin();
    expect(same.status).toBe("active");
    const changed = await upload({ pkg: "company.moonlit.agent", vc: 3, cert: CERT_B });
    const r3: any = await changed.fin();
    expect(r3.status).toBe("pending_approval");
    const cmd: any = await t.run((ctx) => ctx.db.get(r3.commandId));
    expect(cmd.params).toMatchObject({ certChange: true, newPackage: false });
    await t.mutation(internal.mdm.commands.reject, { actor: other, args: { commandId: r3.commandId, reason: "unexpected cert" } });
    expect(await exists(changed.storageId)).toBe(false);
    const list: any = await t.query(internal.agent.catalog.list, { actor: admin, args: {} });
    expect(list.items[0].versions.map((v: any) => v.versionCode)).toEqual([2, 1]);
    expect(list.items[0].signingCertSha256).toBe(CERT_A);

    // approving a cert change moves the package to the new cert
    const again: any = await (await upload({ pkg: "company.moonlit.agent", vc: 4, cert: CERT_B })).fin();
    await approvePublish(again.commandId, "company.moonlit.agent");
    expect(((await t.query(internal.agent.catalog.list, { actor: admin, args: {} })) as any).items[0].signingCertSha256).toBe(CERT_B);
  });

  it("a new package needs the portal; a pending version cannot be released; the same file cannot be reused", async () => {
    const noPortal = { ...admin, via: undefined };
    const x = await upload({ vc: 1, actor: noPortal });
    await expect(x.fin()).rejects.toThrow(/portal/);
    expect(await exists(x.storageId)).toBe(false);

    const y: any = await (await upload({ vc: 1 })).fin();
    expect(y.appId).toBeUndefined(); // no app row until an approval activates a version
    await expect(t.mutation(internal.agent.catalog.setRelease, { actor: admin, args: { packageName: "co.passportos.counter", versionCode: 1, channel: "stable" } })).rejects.toThrow(/waiting for approval/);
    await approvePublish(y.commandId, "co.passportos.counter");
    await expect(upload({ vc: 1 })).rejects.toThrow(/already exists/);
  });

  it("no app row exists before approval, and a second upload of a new package is pending too (no approval bypass)", async () => {
    const v1: any = await (await upload({ vc: 1 })).fin();
    expect(v1.status).toBe("pending_approval");
    expect(await apps()).toHaveLength(0);
    const v2: any = await (await upload({ vc: 2 })).fin();
    expect(v2.status).toBe("pending_approval"); // nothing is active, so this is still a new package
    expect(v2.commandId).not.toBe(v1.commandId);
    expect(await apps()).toHaveLength(0);
    const list: any = await t.query(internal.agent.catalog.list, { actor: admin, args: {} });
    expect(list.items).toEqual([]);
    expect(list.pendingPackages[0].versions.map((x: any) => [x.versionCode, x.status])).toEqual([[2, "pending_approval"], [1, "pending_approval"]]);

    // neither pending version can be released or installed
    for (const vc of [1, 2]) {
      await expect(t.mutation(internal.agent.catalog.setRelease, { actor: admin, args: { packageName: "co.passportos.counter", versionCode: vc, channel: "stable" } })).rejects.toThrow(/waiting for approval/);
    }
    const a = await enrolledAgent(t);
    await expect(
      t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: a.deviceId, type: "install_app", reason: "x", params: { appId: "nope" }, phrase: a.assetTag } }),
    ).rejects.toThrow();

    // approving v1 creates the app; v2 stays pending until it is approved as well
    await approvePublish(v1.commandId, "co.passportos.counter");
    expect(await apps()).toHaveLength(1);
    const app = (await apps())[0];
    await expect(t.mutation(internal.agent.catalog.setRelease, { actor: admin, args: { appId: app._id, versionCode: 2, channel: "stable" } })).rejects.toThrow(/waiting for approval/);
    await expect(
      t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: a.deviceId, type: "install_app", reason: "x", params: { appId: app._id, versionCode: 2 }, phrase: a.assetTag } }),
    ).rejects.toThrow(/not in the catalog/);
    // the next upload of that package is a standard one
    const v3: any = await (await upload({ vc: 3 })).fin();
    expect(v3.status).toBe("active");
    await approvePublish(v2.commandId, "co.passportos.counter");
    await t.mutation(internal.agent.catalog.setRelease, { actor: admin, args: { appId: app._id, versionCode: 2, channel: "stable" } });
  });

  it("rejecting or discarding the only pending version leaves no app row", async () => {
    const r1: any = await (await upload({ vc: 1 })).fin();
    await t.mutation(internal.mdm.commands.reject, { actor: other, args: { commandId: r1.commandId, reason: "no" } });
    expect(await apps()).toHaveLength(0);
    expect(((await t.run((ctx) => ctx.db.query("agentAppVersions").collect())) as any[])).toHaveLength(0);
    const r2: any = await (await upload({ vc: 2 })).fin();
    await t.mutation(internal.mdm.commands.cancel, { actor: admin, args: { commandId: r2.commandId } });
    expect(await apps()).toHaveLength(0);
    const r3 = await upload({ vc: 3 });
    await (r3.fin() as Promise<any>);
    vi.setSystemTime(Date.now() + 61 * 60_000);
    await t.mutation(internal.mdm.commands.expireStale, {});
    expect(await apps()).toHaveLength(0);
    expect(((await t.run((ctx) => ctx.db.query("agentAppVersions").collect())) as any[])).toHaveLength(0);
  });

  it("two waiting uploads with different certs: the second approval is refused for a normal package", async () => {
    const a: any = await (await upload({ vc: 1, cert: CERT_A })).fin();
    const b: any = await (await upload({ vc: 2, cert: CERT_B })).fin();
    await approvePublish(a.commandId, "co.passportos.counter");
    await expect(approvePublish(b.commandId, "co.passportos.counter")).rejects.toThrow(/signing certificate differs/);
    expect(((await apps())[0] as any).signingCertSha256).toBe(CERT_A);
  });

  it("validates the declared metadata", async () => {
    const create = (over: any) =>
      t.mutation(internal.agent.catalog.createUpload, {
        actor: admin,
        args: { packageName: "a.b", versionCode: 1, versionName: "1", sha256: hex(1), signingCertSha256: hex(2), ...over },
      });
    await expect(create({ packageName: "nodots" })).rejects.toThrow(/package name/);
    await expect(create({ versionCode: 0 })).rejects.toThrow(/versionCode/);
    await expect(create({ sha256: "xyz" })).rejects.toThrow(/SHA-256/);
    await expect(create({ isAgent: true })).rejects.toThrow(/agent/);
    // a base64url SHA-256 is accepted and stored as hex
    const b64 = btoa(String.fromCharCode(...new Uint8Array(32).fill(0xaa))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(((await create({ signingCertSha256: b64 })) as any).uploadUrl).toBeTypeOf("string");
  });

  it("the ops are reachable through RPC", async () => {
    const r = await call(t as any, "agent.catalog.list", {});
    expect(r).toEqual({ items: [], pendingPackages: [] });
    const u = await call(t as any, "agent.catalog.createUpload", { packageName: "a.b", versionCode: 1, versionName: "1", sha256: hex(1), signingCertSha256: hex(2) });
    expect(u.uploadId).toBeTypeOf("string");
  });
});

describe("agent enrollment QR", () => {
  async function publishAgent(vc = 1, cert = CERT_A) {
    const bytes = apk(4096, 9 + vc);
    const r: any = await (await upload({ pkg: "company.moonlit.agent", vc, bytes, cert })).fin();
    if (r.commandId) await approvePublish(r.commandId, "company.moonlit.agent");
    await t.mutation(internal.agent.catalog.setRelease, { actor: admin, args: { packageName: "company.moonlit.agent", versionCode: vc, channel: "stable" } });
    return { bytes };
  }

  it("fails clearly when no agent release exists", async () => {
    await expect(t.mutation(internal.agent.enroll.create, { actor: admin, args: {} })).rejects.toThrow(/No Moonlit Agent release/);
    const r = await call(t as any, "agent.enroll.create", {}, { via: "portal" }).catch((e: Error) => e.message);
    expect(String(r)).toMatch(/400/);
  });

  it("builds the exact provisioning payload and stores only a hash of the token", async () => {
    const rel = await publishAgent(1);
    const device = await mkAgentDevice(t);
    const r: any = await t.mutation(internal.agent.enroll.create, { actor: admin, args: { deviceId: device.deviceId, phrase: device.assetTag } });
    expect(r.expiresAt - Date.now()).toBeGreaterThan(59 * 60_000);
    expect(r.expiresAt - Date.now()).toBeLessThanOrEqual(60 * 60_000 + 50);
    expect(r.adbSteps.join("\n")).toContain("dpm set-device-owner company.moonlit.agent/.admin.MoonlitAdminReceiver");
    const qr = JSON.parse(r.qrPayload);
    const X = "android.app.extra.";
    expect(Object.keys(qr).sort()).toEqual(
      [
        "DEVICE_ADMIN_COMPONENT_NAME",
        "DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION",
        "DEVICE_ADMIN_SIGNATURE_CHECKSUM",
        "SKIP_ENCRYPTION",
        "LEAVE_ALL_SYSTEM_APPS_ENABLED",
        "ADMIN_EXTRAS_BUNDLE",
      ]
        .map((k) => `${X}PROVISIONING_${k}`)
        .sort(),
    );
    expect(qr[`${X}PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME`]).toBe("company.moonlit.agent/.admin.MoonlitAdminReceiver");
    expect(qr[`${X}PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION`]).toMatch(/^https?:\/\//);
    const expectCert = btoa(String.fromCharCode(...new Uint8Array(32).fill(0xaa))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(qr[`${X}PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM`]).toBe(expectCert);
    expect(qr[`${X}PROVISIONING_SKIP_ENCRYPTION`]).toBe(false);
    expect(qr[`${X}PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED`]).toBe(true);
    const extras = qr[`${X}PROVISIONING_ADMIN_EXTRAS_BUNDLE`];
    expect(Object.keys(extras).sort()).toEqual(["dmsUrl", "enrollToken"]);
    expect(extras.dmsUrl).toBe("https://dms.test");
    expect(extras.enrollToken).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes

    // only the hash is stored; the token is in no row and no audit entry
    const rows = (await t.run((ctx) => ctx.db.query("agentEnrollments").collect())) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).toBe(await sha256Hex(extras.enrollToken));
    expect(rows[0]).toMatchObject({ deviceId: device.deviceId, purpose: "passport_kiosk", policyKey: "passport-kiosk-agent-v1", createdBySub: admin.sub });
    const dumped = JSON.stringify([rows, (await dump(t)).auditLog]);
    expect(dumped).not.toContain(extras.enrollToken);
    expect(dumped).not.toContain("PROVISIONING");
    void rel;
  });

  it("uses the highest stable release, and revoke kills the token", async () => {
    await publishAgent(1);
    const v2 = await publishAgent(2);
    const r: any = await t.mutation(internal.agent.enroll.create, { actor: admin, args: { purpose: "demo" } });
    const dl = JSON.parse(r.qrPayload)["android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION"] as string;
    const stored = (await t.run((ctx) => ctx.db.query("agentAppVersions").collect())) as any[];
    const ver2 = stored.find((x) => x.versionCode === 2);
    expect(await t.run(async (ctx) => (await ctx.storage.getUrl(ver2.storageId)) === dl)).toBe(true);
    void v2;
    await t.mutation(internal.agent.enroll.revoke, { actor: admin, args: { enrollmentId: r.enrollmentId } });
    const token = JSON.parse(r.qrPayload)["android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE"].enrollToken;
    const res = await t.fetch("/agent/v1/register", { method: "POST", body: JSON.stringify({ enrollToken: token, publicKeyJwk: (await newDeviceKey()).jwk, hardware: { serial: "S" } }) });
    expect(res.status).toBe(401);
  });
});

describe("apps endpoint", () => {
  it("serves url, sha256 and signing cert of active catalog versions only", async () => {
    const a = await enrolledAgent(t);
    const pending: any = await (await upload({ vc: 1 })).fin();
    await approvePublish(pending.commandId, "co.passportos.counter");
    const appId = ((await apps())[0] as any)._id;
    const path = (vc: number) => `/agent/v1/apps/${appId}/${vc}`;
    const v2: any = await (await upload({ vc: 2, cert: CERT_A })).fin();
    expect(v2.status).toBe("active");
    await t.run((ctx) => ctx.db.query("agentAppVersions").collect().then((r: any[]) => ctx.db.patch(r.find((x) => x.versionCode === 2)._id, { status: "pending_approval" })));
    expect((await agentCall(t, "GET", path(2), a.key, a.agentDeviceId)).status).toBe(404); // not approved
    const r = await agentCall(t, "GET", path(1), a.key, a.agentDeviceId);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ versionCode: 1, packageName: "co.passportos.counter", sha256: await sha256Hex(apk(2048, 1)), signingCertSha256: CERT_A });
    expect(r.json.url).toMatch(/^https?:\/\//);
    expect((await agentCall(t, "GET", path(9), a.key, a.agentDeviceId)).status).toBe(404);
    expect((await agentCall(t, "GET", `/agent/v1/apps/garbage/1`, a.key, a.agentDeviceId)).status).toBe(404);
  });

  it("install_app resolves the catalog version and delivers it to the device", async () => {
    const a = await enrolledAgent(t);
    const p: any = await (await upload({ vc: 1 })).fin();
    await approvePublish(p.commandId, "co.passportos.counter");
    p.appId = ((await apps())[0] as any)._id;
    await t.mutation(internal.agent.catalog.setRelease, { actor: admin, args: { appId: p.appId, versionCode: 1, channel: "stable" } });
    const c: any = await t.mutation(internal.mdm.commands.request, {
      actor: admin,
      args: { deviceId: a.deviceId, type: "install_app", reason: "roll out", params: { appId: p.appId }, phrase: a.assetTag },
    });
    const r = await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
    expect(r.json.commands[0]).toMatchObject({ id: c.commandId, type: "install_app", params: { appId: p.appId, versionCode: 1, packageName: "co.passportos.counter" } });
    await expect(
      t.mutation(internal.mdm.commands.request, { actor: admin, args: { deviceId: a.deviceId, type: "install_app", reason: "x", params: { appId: p.appId, versionCode: 7 }, phrase: a.assetTag } }),
    ).rejects.toThrow(/not in the catalog/);
  });
});

describe("agent policies", () => {
  it("seeds passport-kiosk-agent-v1 and bumps the version only after approval", async () => {
    const list: any = await t.mutation(internal.agent.policies.list, { actor: admin, args: {} });
    expect(list.items.map((p: any) => [p.key, p.version])).toEqual([["passport-kiosk-agent-v1", 1], ["moonlit-demo-agent-v1", 1], ["passport-demo-lock-v1", 1]]);
    const cur = list.items[0].body;

    await expect(t.mutation(internal.agent.policies.propose, { actor: { ...admin, via: undefined }, args: { key: "passport-kiosk-agent-v1", body: { ...cur, reportLocation: true }, reason: "r" } })).rejects.toThrow(/portal/);
    await expect(t.mutation(internal.agent.policies.propose, { actor: admin, args: { key: "passport-kiosk-agent-v1", body: cur, reason: "r" } })).rejects.toThrow(/no changes/);
    await expect(t.mutation(internal.agent.policies.propose, { actor: admin, args: { key: "passport-kiosk-agent-v1", body: { ...cur, bogus: 1 }, reason: "r" } })).rejects.toThrow(/Unknown policy field/);
    await expect(t.mutation(internal.agent.policies.propose, { actor: admin, args: { key: "passport-kiosk-agent-v1", body: { ...cur, heartbeatSeconds: 1 }, reason: "r" } })).rejects.toThrow(/heartbeatSeconds/);

    const p: any = await t.mutation(internal.agent.policies.propose, { actor: admin, args: { key: "passport-kiosk-agent-v1", body: { ...cur, reportLocation: true }, reason: "need locate" } });
    expect(p.status).toBe("awaiting_approval");
    await expect(t.mutation(internal.agent.policies.propose, { actor: admin, args: { key: "passport-kiosk-agent-v1", body: { ...cur, reportLocation: true, pollSeconds: 20 }, reason: "again" } })).rejects.toThrow(/already awaiting/);
    expect(((await t.mutation(internal.agent.policies.get, { actor: admin, args: { key: "passport-kiosk-agent-v1" } })) as any).version).toBe(1);
    const pending: any = await t.query(internal.mdm.commands.approvalsPending, { actor: admin, args: {} });
    expect(pending.items[0]).toMatchObject({ type: "policy_change", targetKey: "passport-kiosk-agent-v1" });
    expect(pending.items[0].params.body).toBeUndefined();
    expect(pending.items[0].params.changedKeys).toEqual(["reportLocation"]);

    await expect(t.mutation(internal.mdm.commands.approve, { actor: other, args: { commandId: p.commandId, phrase: "ML-0001" } })).rejects.toThrow(/Type .*passport-kiosk-agent-v1.* to approve/);
    await t.mutation(internal.mdm.commands.approve, { actor: other, args: { commandId: p.commandId, phrase: "passport-kiosk-agent-v1" } });
    const after: any = await t.mutation(internal.agent.policies.get, { actor: admin, args: { key: "passport-kiosk-agent-v1" } });
    expect(after).toMatchObject({ version: 2 });
    expect(after.body.reportLocation).toBe(true);
    expect((await dump(t)).auditLog.map((x: any) => x.action)).toContain("agent.policy.update");

    // the device sees the new version on its next heartbeat
    const a = await enrolledAgent(t);
    expect((await agentCall(t, "POST", "/agent/v1/heartbeat", a.key, a.agentDeviceId, { telemetry: { policyVersionApplied: 1 } })).json.policyVersion).toBe(2);
    expect(((await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId)) as any).json.version).toBe(2);
  });

  it("assign: standard before the device applied any policy, destructive after", async () => {
    const cur = ((await t.mutation(internal.agent.policies.list, { actor: admin, args: {} })) as any).items[0].body;
    const mk = async (key: string) => {
      const p: any = await t.mutation(internal.agent.policies.propose, { actor: admin, args: { key, body: { ...cur, reportLocation: true }, reason: "new" } });
      await t.mutation(internal.mdm.commands.approve, { actor: other, args: { commandId: p.commandId, phrase: key } });
    };
    await mk("kiosk-b");
    await mk("kiosk-c");
    const a = await enrolledAgent(t);
    const first: any = await t.mutation(internal.agent.policies.assign, { actor: admin, args: { deviceId: a.deviceId, key: "kiosk-b" } });
    expect(first.status).toBe("done"); // fresh device, nothing applied yet
    await agentCall(t, "POST", "/agent/v1/heartbeat", a.key, a.agentDeviceId, { telemetry: { policyVersionApplied: 1 } });
    const second: any = await t.mutation(internal.agent.policies.assign, { actor: admin, args: { deviceId: a.deviceId, key: "kiosk-c" } });
    expect(second.status).toBe("awaiting_approval");
    await expect(t.mutation(internal.agent.policies.assign, { actor: { ...admin, via: undefined }, args: { deviceId: a.deviceId, key: "kiosk-c" } })).rejects.toThrow(/portal|already/);
    await t.mutation(internal.mdm.commands.approve, { actor: other, args: { commandId: second.commandId, phrase: a.assetTag } });
    expect(((await t.run((ctx) => ctx.db.get(a.deviceId))) as any).mdmPolicyKey).toBe("kiosk-c");
    const del = await agentCall(t, "GET", "/agent/v1/commands", a.key, a.agentDeviceId);
    expect(del.json.commands[0]).toMatchObject({ type: "policy_change", params: { policyKey: "kiosk-c" } });
    expect(((await agentCall(t, "GET", "/agent/v1/policy", a.key, a.agentDeviceId)) as any).json.policy.reportLocation).toBe(true);
    await expect(t.mutation(internal.agent.policies.assign, { actor: admin, args: { deviceId: a.deviceId, key: "missing" } })).rejects.toThrow(/not found/);
  });
});

void vi;
